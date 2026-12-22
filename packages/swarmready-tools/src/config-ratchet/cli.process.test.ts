import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "../../../../tools/git.ts";
import { describe, regressions } from "./compare.ts";
import { loadConfig } from "./config.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const alias = fileURLToPath(new URL("../aliases/config-ratchet.ts", import.meta.url));
const invocations = [
  { name: "multicall", command: [cli, "config-ratchet"] },
  { name: "alias", command: [alias] },
] as const;
const config = ".oxlintrc.json";
const allowlist = ".swarmready/config-ratchet/.oxlintrc.json";
const protectedRule = "eslint/max-params";
const importRule = "import/no-relative-parent-imports";
const guard = "swarmready/no-policy-suppression";
const quiet = { status: 0, stdout: "", stderr: "" };
type Files = Record<string, string | object>;

function git(cwd: string, ...args: string[]): void {
  assert.deepEqual(
    runCommand(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=noreply@example.invalid", ...args],
      cwd,
    ),
    quiet,
  );
}

async function commit(cwd: string, files: Files): Promise<void> {
  for (const [name, contents] of Object.entries(files)) {
    const file = join(cwd, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "fixture");
}

async function repository(t: TestContext, base: Files): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "config-ratchet-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-qb", "main");
  await commit(cwd, base);
  git(cwd, "switch", "-qc", "change");
  return cwd;
}

function check(cwd: string, ...args: string[]) {
  return runCommand(process.execPath, [alias, "--base", "main", ...args], cwd);
}

type Envelope = {
  schema: number;
  ok: boolean;
  command: string;
  data: {
    regressions: {
      config: string;
      change: unknown[];
      description: string;
      exceptionDirectory: string;
    }[];
    applied: { fragment: string; change: unknown[]; reason: string }[];
  };
  warnings: unknown[];
  error: { code: string; message: string; nextAction: string } | null;
};

function envelope(cwd: string, command: readonly string[], ...args: string[]) {
  const { status, stdout, stderr } = runCommand(
    process.execPath,
    [...command, ...args, "--json"],
    cwd,
  );
  assert.equal(stderr, "");
  assert.match(stdout, /^[^\p{Cc}\u2028\u2029]+\n$/u);
  return { status, ...(JSON.parse(stdout) as Envelope) };
}

/** The CLI escapes the separators JSON leaves raw, so each entry stays on one line. */
function oneLine(text: string): string {
  return text.replaceAll(
    /[\u0085\u2028\u2029]/gu,
    (char) => `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0")}`,
  );
}

function applied(file: string, change: unknown[], reason: string) {
  return {
    status: 0,
    stdout: `swarmready-config-ratchet: applied ${JSON.stringify(file)}: ${oneLine(JSON.stringify({ change, reason }))}\n`,
    stderr: "",
  };
}

void test("protects type-aware options and accepts exact exceptions", async (t) => {
  for (const setting of ["typeAware", "typeCheck"]) {
    await t.test(setting, async (t) => {
      const cwd = await repository(t, { [config]: { options: { [setting]: true } } });
      const load = (options: object) =>
        loadConfig("fixture", config, JSON.stringify({ options }), new Map());
      for (const options of [{ [setting]: false }, {}]) {
        const changes = regressions(load({ [setting]: true }), load(options), "root");
        const change = changes.get(JSON.stringify(["setting", setting]));
        assert.ok(change !== undefined);
        assert.match(describe(change), new RegExp(`${setting} disabled`, "u"));
        assert.equal(changes.size, 1);
        await commit(cwd, { [config]: { options } });
        const result = check(cwd);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, new RegExp(`${setting} disabled`, "u"));
        assert.ok(result.stderr.includes(JSON.stringify(["setting", setting])));
        assert.ok(result.stderr.includes(allowlist));
      }
      await commit(cwd, {
        [`${allowlist}/${setting.toLowerCase()}.json`]: {
          change: ["setting", setting],
          reason: "Retire the type-aware policy.",
        },
      });
      assert.deepEqual(
        check(cwd),
        applied(
          `${allowlist}/${setting.toLowerCase()}.json`,
          ["setting", setting],
          "Retire the type-aware policy.",
        ),
      );
    });
    await t.test(`${setting} can be enabled`, () => {
      const load = (value: boolean) =>
        loadConfig("fixture", config, JSON.stringify({ options: { [setting]: value } }), new Map());
      assert.equal(regressions(load(false), load(true), "root").size, 0);
    });
  }
});

void test("compares effective type-aware options across inherited configs", async (t) => {
  const cwd = await repository(t, {
    [config]: { extends: ["policy.json"], options: { typeCheck: true } },
    "policy.json": { options: { typeAware: true, typeCheck: false } },
  });
  await commit(cwd, { [config]: { extends: ["policy.json"] } });
  const removed = check(cwd);
  assert.equal(removed.status, 1, removed.stderr);
  assert.match(removed.stderr, /options\.typeCheck disabled/u);
  assert.doesNotMatch(removed.stderr, /typeAware disabled/u);
  await commit(cwd, {
    [config]: { extends: ["policy.json"], options: { typeAware: false, typeCheck: true } },
  });
  const overridden = check(cwd);
  assert.equal(overridden.status, 1, overridden.stderr);
  assert.match(overridden.stderr, /options\.typeAware disabled/u);
  assert.doesNotMatch(overridden.stderr, /typeCheck disabled/u);
});

void test("a nested config can omit root-only type-aware options", async (t) => {
  const rules = { [protectedRule]: "error" };
  const cwd = await repository(t, {
    [config]: { options: { typeAware: true, typeCheck: true }, rules },
  });
  await commit(cwd, { "app/.oxlintrc.json": { rules } });
  assert.deepEqual(check(cwd), quiet);
});

void test("Git pathspec environment flags cannot hide root and nested regressions", async (t) => {
  const cwd = await repository(t, { [config]: { rules: { [protectedRule]: "error" } } });
  const weakened = { rules: { [protectedRule]: "off" } };
  await commit(cwd, { [config]: weakened, "app/.oxlintrc.json": weakened });
  await writeFile(
    join(cwd, "git.env"),
    "GIT_LITERAL_PATHSPECS=1\nGIT_GLOB_PATHSPECS=1\nGIT_NOGLOB_PATHSPECS=1\nGIT_ICASE_PATHSPECS=1\n",
  );
  const result = runCommand(process.execPath, ["--env-file=git.env", alias, "--base", "main"], cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^"\.oxlintrc\.json":.*max-params.*off/mu);
  assert.match(result.stderr, /^"app\/\.oxlintrc\.json":.*max-params.*off/mu);
});

void test("reports weakening in inherited rules, overrides, ignores and the protected list", async (t) => {
  const cwd = await repository(t, {
    [config]: { extends: ["policy/shared.json"], ignorePatterns: ["dist/**"] },
    "policy/shared.json": {
      rules: {
        "max-params": ["deny", 4],
        complexity: 2,
        [guard]: ["error", { rules: [protectedRule, { rule: "eslint/complexity" }] }],
      },
      overrides: [{ files: ["existing/**"], rules: { "max-params": "off" } }],
      ignorePatterns: ["unused/**"],
    },
  });
  await commit(cwd, {
    [config]: {
      extends: ["policy/shared.json"],
      ignorePatterns: ["dist/**", "src/new/**"],
      overrides: [{ files: ["src/new/**"], rules: { [protectedRule]: [0] } }],
    },
    "policy/shared.json": {
      rules: { [protectedRule]: "warn", [guard]: ["deny", { rules: [protectedRule] }] },
      overrides: [{ files: ["existing/**"], rules: { [protectedRule]: "allow" } }],
      ignorePatterns: ["still-unused/**"],
    },
  });
  const { status, stdout, stderr } = check(cwd);
  assert.equal(status, 1, stderr);
  assert.equal(stdout, "");
  const lines = stderr.trimEnd().split("\n");
  assert.equal(lines.length, 7, stderr);
  for (const [kind, detail] of [
    ["rule", '"eslint/max-params","warn"'],
    ["rule", '"eslint/complexity","unset"'],
    ["override", '"eslint/max-params","off"'],
    ["ignore-order", '"src/new/**"'],
    ["protected", '"eslint/complexity"'],
  ] as const) {
    assert.equal(
      lines.filter((line) => line.includes(`["${kind}",`) && line.includes(detail)).length,
      1,
    );
  }
  assert.ok(
    lines.every((line) => line.includes("reviewed configuration") && line.includes(allowlist)),
  );
});

void test("passes comments, preset inheritance, ordinary edits, and stronger policy", async (t) => {
  const cwd = await repository(t, {
    [config]: `{ // JSONC is supported by Oxlint
      "extends": ["./node_modules/@swarm-ax/swarmready/presets/node-cli.json", "./policy.json"],
      "ignorePatterns": ["dist/**",],
      "overrides": [{ "files": ["b/**", "a/**"], "rules": { "max-params": 0 } }],
    }`,
    "policy.json": { rules: { "max-params": "deny" } },
  });
  await commit(cwd, {
    [config]: {
      extends: ["./node_modules/@swarm-ax/swarmready/presets/node-cli.json", "./policy.json"],
      rules: { [protectedRule]: 2, "eslint/no-console": "off" },
      overrides: [{ files: ["a/**", "b/**"], rules: { [protectedRule]: "allow" } }],
    },
    "policy.json": { rules: { [protectedRule]: "warn", [guard]: "deny" } },
  });
  assert.deepEqual(check(cwd), quiet);
});

void test("allows a first config but fails when an existing config is removed", async (t) => {
  const cwd = await repository(t, { README: "first commit" });
  await commit(cwd, { [config]: {} });
  assert.deepEqual(check(cwd), quiet);
  git(cwd, "branch", "-f", "main", "HEAD");
  await rm(join(cwd, config));
  git(cwd, "commit", "-qam", "remove config");
  const result = check(cwd);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^.*Restore[^\n]+\n$/u);
});

void test("compares new nested configs with root policy and existing configs with their base", async (t) => {
  const nested = "packages/with space/.oxlintrc.json";
  const nestedAllowlist = `.swarmready/config-ratchet/${nested}`;
  const root = {
    plugins: ["import"],
    rules: {
      "import/no-cycle": "error",
      [guard]: ["error", { rules: ["import/no-cycle", "complexity"] }],
    },
  };
  const compatible = {
    extends: ["../../.oxlintrc.json"],
    rules: { complexity: "warn", "import/no-cycle": "error" },
  };
  const cwd = await repository(t, { [config]: root });
  await commit(cwd, { [nested]: { ...compatible, rules: { "import/no-cycle": "off" } } });
  const added = check(cwd);
  assert.equal(added.status, 1, added.stderr);
  assert.match(added.stderr, /^"packages\/with space\/\.oxlintrc\.json":.*import\/no-cycle/u);
  assert.ok(added.stderr.includes(`${nestedAllowlist}/`));
  assert.equal(added.stderr.trimEnd().split("\n").length, 1);

  await commit(cwd, { [nested]: compatible });
  assert.deepEqual(check(cwd), quiet);
  git(cwd, "branch", "-f", "main", "HEAD");
  await commit(cwd, { [nested]: { ...compatible, rules: { complexity: "error" } } });
  assert.deepEqual(check(cwd), quiet);

  await commit(cwd, { [nested]: { ...compatible, rules: { "import/no-cycle": "warn" } } });
  const changed = check(cwd);
  assert.equal(changed.status, 1, changed.stderr);
  assert.ok(changed.stderr.includes('["rule","import/no-cycle","warn"]'));
  await commit(cwd, {
    [`${nestedAllowlist}/cycle.json`]: {
      change: ["rule", "import/no-cycle", "warn"],
      reason: "Allow cycles during migration.",
    },
  });
  assert.deepEqual(
    check(cwd),
    applied(
      `${nestedAllowlist}/cycle.json`,
      ["rule", "import/no-cycle", "warn"],
      "Allow cycles during migration.",
    ),
  );
});

void test("compares a removed nested config with its nearest surviving config", async (t) => {
  const parent = "packages/.oxlintrc.json";
  const nested = "packages/app/.oxlintrc.json";
  const rules = { [protectedRule]: "error", complexity: "error" };
  const cwd = await repository(t, {
    [config]: {},
    [parent]: { rules },
    [nested]: { rules },
  });
  await rm(join(cwd, nested));
  await commit(cwd, { README: "Remove a redundant config." });
  assert.deepEqual(check(cwd), quiet);

  await rm(join(cwd, parent));
  await commit(cwd, { README: "Remove the parent config." });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /"packages\/app\/\.oxlintrc\.json":.*eslint\/max-params.*unset/u);
});

void test("finds nested configs in a tree with more than 1 MiB of tracked path names", async (t) => {
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: "error" } },
    "app/.oxlintrc.json": { rules: { [protectedRule]: "error" } },
  });
  const blob = runCommand("git", ["rev-parse", `HEAD:${config}`], cwd).stdout.trim();
  const files = Array.from(
    { length: 20_000 },
    (_, index) =>
      `100644 ${blob}\tfixtures/large-tree/generated/source-file-with-a-long-name-${index}.txt\n`,
  ).join("");
  assert.deepEqual(runCommand("git", ["update-index", "--index-info"], cwd, files), quiet);
  git(cwd, "commit", "-qm", "large tree");
  assert.deepEqual(check(cwd), quiet);
});

void test("compares a new nested config against its nearest base ancestor", async (t) => {
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: "warn" } },
    "packages/.oxlintrc.jsonc": { rules: { [protectedRule]: "error" } },
  });
  await commit(cwd, {
    "packages/app/.oxlintrc.json": { rules: { [protectedRule]: "warn" } },
  });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^"packages\/app\/\.oxlintrc\.json":.*max-params.*warn/u);
});

void test("checks nested JSONC and rejects the two Oxlint config names in one directory", async (t) => {
  const cwd = await repository(t, { [config]: { rules: { [protectedRule]: "error" } } });
  await commit(cwd, {
    "a/.oxlintrc.jsonc": '{ // JSONC comment\n"rules": {"max-params": "off"}}',
  });
  const regression = check(cwd);
  assert.equal(regression.status, 1, regression.stderr);
  assert.match(regression.stderr, /^"a\/\.oxlintrc\.jsonc":.*max-params.*off/u);

  await commit(cwd, { "a/.oxlintrc.json": { rules: { [protectedRule]: "error" } } });
  const conflict = check(cwd);
  assert.equal(conflict.status, 2, conflict.stderr);
  assert.match(conflict.stderr, /a\/\.oxlintrc\.json.*a\/\.oxlintrc\.jsonc.*Keep one/u);
});

void test("checks the effects of changed JSONC extends on an unchanged nested config", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "app/.oxlintrc.json": { extends: ["../policy.jsonc"] },
    "policy.jsonc": { rules: { [protectedRule]: "error" } },
  });
  await commit(cwd, { "policy.jsonc": { rules: { [protectedRule]: "warn" } } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^"app\/\.oxlintrc\.json":.*max-params.*warn/u);
});

void test("falls back from an invalid base config and reports an invalid head config", async (t) => {
  const nested = "app/.oxlintrc.json";
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: "error" } },
    [nested]: "{",
  });
  assert.equal(check(cwd).status, 2);
  await commit(cwd, { [nested]: { rules: { [protectedRule]: "warn" } } });
  const weakening = check(cwd);
  assert.equal(weakening.status, 1, weakening.stderr);
  assert.match(weakening.stderr, /^"app\/\.oxlintrc\.json":.*max-params.*warn/u);
  await rm(join(cwd, nested));
  await commit(cwd, { README: "Remove the invalid base config." });
  assert.deepEqual(check(cwd), quiet);
});

void test("an added exception fragment approves one exact change", async (t) => {
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: "error" } },
    [`${allowlist}/old.json`]: { change: ["rule", protectedRule, "warn"], reason: "Old approval." },
  });
  await commit(cwd, { [config]: { rules: { [protectedRule]: "warn" } } });
  const oldOnly = check(cwd);
  assert.equal(oldOnly.status, 1);
  assert.equal(oldOnly.stdout, "");
  await commit(cwd, {
    [`${allowlist}/legacy-api.json`]: {
      change: ["rule", protectedRule, "warn"],
      reason: "Keep the published callback signature during migration.",
    },
  });
  assert.deepEqual(
    check(cwd),
    applied(
      `${allowlist}/legacy-api.json`,
      ["rule", protectedRule, "warn"],
      "Keep the published callback signature during migration.",
    ),
  );
  await commit(cwd, { [config]: { rules: { [protectedRule]: "off" } } });
  const result = check(cwd);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\["rule","eslint\/max-params","off"\]/u);
});

void test("only reports applied fragments and escapes multiline reasons", async (t) => {
  const cwd = await repository(t, { [config]: { rules: { [protectedRule]: "error" } } });
  const change = ["rule", protectedRule, "warn"];
  const reason = "Temporary exception.\nRemove after migration.";
  await commit(cwd, {
    [`${allowlist}/a.json`]: { change, reason },
    [`${allowlist}/b.json`]: { change, reason: "Duplicate." },
    [`${allowlist}/unused.json`]: { change: ["plugin", "import"], reason: "Unused." },
  });
  assert.deepEqual(check(cwd), quiet);
  await commit(cwd, { [config]: { rules: { [protectedRule]: "warn" } } });
  assert.deepEqual(check(cwd), applied(`${allowlist}/a.json`, change, reason));
});

void test("reports removal of an explicit built-in plugin and accepts its exception", async (t) => {
  const rules = { [importRule]: "error" };
  const cwd = await repository(t, {
    [config]: { extends: ["policy.json"], rules },
    "policy.json": { plugins: ["import-x", "eslint"] },
  });
  await commit(cwd, { "policy.json": { plugins: ["import", "eslint"] } });
  assert.deepEqual(check(cwd), quiet);
  await commit(cwd, { "policy.json": { plugins: ["eslint"] } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["plugin","import"\]/u);
  await commit(cwd, {
    [`${allowlist}/import.json`]: { change: ["plugin", "import"], reason: "Retire this check." },
  });
  assert.deepEqual(
    check(cwd),
    applied(`${allowlist}/import.json`, ["plugin", "import"], "Retire this check."),
  );
});

void test("reports omission of a default plugin from an explicit list", async (t) => {
  const rules = { "oxc/no-barrel-file": "error", [protectedRule]: "error" };
  const cwd = await repository(t, { [config]: { rules } });
  await commit(cwd, { [config]: { plugins: ["unicorn", "typescript"], rules } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["plugin","oxc"\]/u);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1);
});

void test("reports #295 and keeps its approval after rebasing over an unrelated override", async (t) => {
  const rule = "eslint/no-debugger";
  const legacy = { files: ["src/legacy/**"], rules: { "no-debugger": "off" } };
  const general = { files: ["src/**"], rules: { "no-debugger": "error" } };
  const docs = { files: ["docs/**"], rules: { "no-debugger": "warn" } };
  const rules = { [guard]: ["error", { rules: [rule] }] };
  const withOverrides = (...overrides: (typeof legacy)[]): Files => ({
    [config]: JSON.stringify({ rules, overrides }, null, 2),
  });
  const cwd = await repository(t, withOverrides(docs, legacy, general));
  await commit(cwd, withOverrides(docs, general, legacy));
  const change = [
    "override-order",
    rule,
    [[general.files, []], "error", []],
    [[legacy.files, []], "off", []],
  ];
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1);
  assert.ok(result.stderr.includes(JSON.stringify(change)), result.stderr);
  assert.ok(result.stderr.includes(allowlist), result.stderr);

  const file = `${allowlist}/legacy-debugger.json`;
  const reason = "Allow debugger statements in legacy code during migration.";
  await commit(cwd, { [file]: { change, reason } });
  assert.deepEqual(check(cwd), applied(file, change, reason));

  const unrelated = { files: ["tools/**"], rules: { "no-debugger": "error" } };
  git(cwd, "switch", "-q", "main");
  await commit(cwd, withOverrides(unrelated, docs, legacy, general));
  git(cwd, "switch", "-q", "change");
  git(cwd, "rebase", "-q", "main");
  assert.deepEqual(check(cwd), applied(file, change, reason));
});

void test("allows swapping overrides that cannot weaken a protected rule", async (t) => {
  const off = { [protectedRule]: "off" };
  const error = { [protectedRule]: "error" };
  for (const [name, first, second] of [
    [
      "disjoint directories",
      { files: ["./src/**"], rules: off },
      { files: ["test/**"], rules: error },
    ],
    [
      "sibling directories with a common prefix",
      { files: ["packages/p/**"], rules: off },
      { files: ["packages/p2/**"], rules: error },
    ],
    ["disjoint extensions", { files: ["*.ts"], rules: off }, { files: ["*.js"], rules: error }],
    [
      "exact exclusion",
      { files: ["src/**"], excludeFiles: ["src/legacy/**"], rules: off },
      { files: ["src/legacy/**"], rules: error },
    ],
    [
      "unprotected rule",
      { files: ["src/**"], rules: { "no-debugger": "off" } },
      { files: ["src/legacy/**"], rules: { "no-debugger": "error" } },
    ],
    [
      "identical settings",
      { files: ["src/**"], rules: error },
      { files: ["src/legacy/**"], rules: error },
    ],
    [
      "stronger severity",
      { files: ["src/**"], rules: error },
      { files: ["src/legacy/**"], rules: off },
    ],
  ] as const) {
    await t.test(name, async (t) => {
      const cwd = await repository(t, { [config]: { overrides: [first, second] } });
      await commit(cwd, { [config]: { overrides: [second, first] } });
      assert.deepEqual(check(cwd), quiet);
    });
  }
});

void test("reports reordered overlapping globs after Oxlint path normalization", async (t) => {
  for (const glob of ["./src/legacy/**", "a.js", "**/legacy/**"]) {
    await t.test(glob, async (t) => {
      const first = { files: [glob], rules: { [protectedRule]: "off" } };
      const second = { files: ["src/**"], rules: { [protectedRule]: "error" } };
      const cwd = await repository(t, { [config]: { overrides: [first, second] } });
      await commit(cwd, { [config]: { overrides: [second, first] } });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /\["override-order","eslint\/max-params",/u);
    });
  }
});

void test("checks reordered rules newly protected by a scoped policy at HEAD", async (t) => {
  const rule = "eslint/no-debugger";
  const rules = { [guard]: ["error", { rules: [] }] };
  const legacy = { files: ["src/legacy/**"], rules: { [rule]: "off" } };
  const general = { files: ["src/**"], rules: { [rule]: "error" } };
  const cwd = await repository(t, { [config]: { rules, overrides: [legacy, general] } });
  const scoped = { ...general, rules: { ...general.rules, [guard]: ["error", { rules: [rule] }] } };
  await commit(cwd, { [config]: { rules, overrides: [scoped, legacy] } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["override-order","eslint\/no-debugger",/u);
});

void test("reports reordered options when glob overlap is uncertain", async (t) => {
  const first = { files: ["{src,test}/**"], rules: { [protectedRule]: ["error", { max: 5 }] } };
  const second = { files: ["src/**"], rules: { [protectedRule]: ["error", { max: 3 }] } };
  const cwd = await repository(t, { [config]: { overrides: [first, second] } });
  await commit(cwd, { [config]: { overrides: [second, first] } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stderr.includes(
      JSON.stringify([
        "override-order",
        protectedRule,
        [[second.files, []], "error", [{ max: 3 }]],
        [[first.files, []], "error", [{ max: 5 }]],
      ]),
    ),
    result.stderr,
  );
});

void test("reports when reordering identical scopes drops a warning to off", async (t) => {
  const files = ["src/**"];
  const disabled = { files, rules: { [protectedRule]: "off" } };
  const warning = { files, rules: { [protectedRule]: "warn" } };
  const cwd = await repository(t, { [config]: { overrides: [disabled, warning] } });
  await commit(cwd, { [config]: { overrides: [warning, disabled] } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1);
  assert.ok(result.stderr.includes(JSON.stringify(["override", protectedRule, "off", files, []])));
});

void test("reports removal of an override's built-in plugin", async (t) => {
  const entry = { files: ["src/**"], rules: { [importRule]: "error" } };
  const cwd = await repository(t, {
    [config]: { plugins: [], overrides: [{ ...entry, plugins: ["import"] }] },
  });
  await commit(cwd, { [config]: { plugins: [], overrides: [entry] } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(JSON.stringify(["plugin", "import", ["src/**"], []])));
});

void test("compares all protected rule options by value at the root and in overrides", async (t) => {
  const restricted = "eslint/no-restricted-imports";
  const message = "Use the replacement.";
  const paths = [{ name: "legacy", message }];
  const root = { [protectedRule]: ["error", { max: 3 }] };
  const entry = { files: ["src/**"], excludeFiles: ["src/test/**"] };
  const cwd = await repository(t, {
    [config]: {
      rules: root,
      overrides: [{ ...entry, rules: { [restricted]: ["error", { paths }] } }],
    },
  });
  await commit(cwd, {
    [config]: {
      rules: root,
      overrides: [
        {
          ...entry,
          rules: { [restricted]: ["error", { paths: [{ message, name: "legacy" }] }] },
        },
      ],
    },
  });
  assert.deepEqual(check(cwd), quiet);
  await commit(cwd, {
    [config]: {
      rules: { [protectedRule]: ["error", { max: 100 }] },
      overrides: [{ ...entry, rules: { [restricted]: ["error", { paths: [] }] } }],
    },
  });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["options","eslint\/max-params"/u);
  assert.match(
    result.stderr,
    /\["options","eslint\/no-restricted-imports".*\["src\/\*\*"\],\["src\/test\/\*\*"\]\]/u,
  );
  assert.equal(result.stderr.trimEnd().split("\n").length, 2);
  await commit(cwd, {
    [`${allowlist}/params.json`]: {
      change: ["options", protectedRule, [{ max: 3 }], [{ max: 100 }]],
      reason: "Allow the published signature during migration.",
    },
  });
  assert.doesNotMatch(check(cwd).stderr, /max-params/u);
  await commit(cwd, {
    [config]: { rules: { [protectedRule]: ["error", { max: 101 }] } },
  });
  assert.match(check(cwd).stderr, /\["options","eslint\/max-params"/u);
});

void test("disabling a protected rule with options needs only the severity exception", async (t) => {
  const entry = { files: ["src/**"] };
  const enabled = { [protectedRule]: ["error", { max: 3 }] };
  const disabled = { [protectedRule]: "off" };
  const cwd = await repository(t, { [config]: { rules: enabled } });
  for (const [next, change] of [
    [{ rules: disabled }, ["rule", protectedRule, "off"]],
    [
      { rules: enabled, overrides: [{ ...entry, rules: disabled }] },
      ["override", protectedRule, "off", entry.files, []],
    ],
  ] as const) {
    await commit(cwd, { [config]: next });
    const result = check(cwd);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.trimEnd().split("\n").length, 1, result.stderr);
    assert.ok(result.stderr.includes(JSON.stringify(change)));
    await commit(cwd, {
      [`${allowlist}/${change[0]}.json`]: { change, reason: "Allow the published signature." },
    });
    assert.deepEqual(
      check(cwd),
      applied(`${allowlist}/${change[0]}.json`, [...change], "Allow the published signature."),
    );
  }
});

void test("deleting a protected rule with options needs only the severity exception", async (t) => {
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: ["error", { max: 3 }] } },
  });
  const change = ["rule", protectedRule, "unset"] as const;
  await commit(cwd, { [config]: { rules: {} } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1, result.stderr);
  assert.ok(result.stderr.includes(JSON.stringify(change)));
  await commit(cwd, {
    [`${allowlist}/rule.json`]: { change, reason: "Allow the published signature." },
  });
  assert.deepEqual(
    check(cwd),
    applied(`${allowlist}/rule.json`, [...change], "Allow the published signature."),
  );
});

void test("prints one line per applied exception fragment", async (t) => {
  const off = { [protectedRule]: "off" };
  // The pending pattern carries the separators; z.json holds the change that sorts first.
  const [a, b] = [{ files: ["a\u2028\u2029\u0085/**"] }, { files: ["b/**"] }];
  const changes = [
    ["override", protectedRule, "off", a.files, []],
    ["override", protectedRule, "off", b.files, []],
  ];
  const cwd = await repository(t, { [config]: { rules: { [protectedRule]: "error" } } });
  await commit(cwd, {
    [config]: {
      rules: { [protectedRule]: "error" },
      overrides: [
        { ...a, rules: off },
        { ...b, rules: off },
      ],
    },
  });
  const separated = "Allow the\u2028published\u2029signature\u0085now.";
  await commit(cwd, {
    [`${allowlist}/b.json`]: { change: changes[1], reason: "Allow the second scope." },
  });
  const mixed = check(cwd);
  assert.equal(mixed.status, 1, mixed.stderr);
  assert.equal(
    mixed.stdout,
    applied(`${allowlist}/b.json`, changes[1] ?? [], "Allow the second scope.").stdout,
  );
  assert.match(mixed.stderr, /^[^\n\r\u0085\u2028\u2029]+\n$/u);
  assert.ok(mixed.stderr.includes(oneLine(JSON.stringify(changes[0]))), mixed.stderr);
  await commit(cwd, { [`${allowlist}/z.json`]: { change: changes[0], reason: separated } });
  const both = check(cwd);
  assert.equal(both.status, 0, both.stderr);
  assert.equal(both.stderr, "");
  assert.equal(
    both.stdout,
    applied(`${allowlist}/b.json`, changes[1] ?? [], "Allow the second scope.").stdout +
      applied(`${allowlist}/z.json`, changes[0] ?? [], separated).stdout,
  );
  assert.doesNotMatch(both.stdout, /[\u0085\u2028\u2029]/u);
  assert.equal(both.stdout.split("\n").length, 3);
});

void test("a single empty rule options object is equivalent to omitting options", async (t) => {
  const [plain, empty] = ["error", ["error", {}]];
  const cwd = await repository(t, {
    [config]: {
      rules: { [protectedRule]: plain },
      overrides: [{ files: ["src/**"], rules: { [protectedRule]: empty } }],
    },
  });
  await commit(cwd, {
    [config]: {
      rules: { [protectedRule]: empty },
      overrides: [{ files: ["src/**"], rules: { [protectedRule]: plain } }],
    },
  });
  assert.deepEqual(check(cwd), quiet);
});

void test("an ignore exception approves only the exact before and after sequences", async (t) => {
  const base = ["src/**", "!src/keep.ts"];
  const reordered = ["!src/keep.ts", "src/**"];
  const duplicated = [...base, "src/**"];
  const cwd = await repository(t, { [config]: { ignorePatterns: base } });
  for (const [edit, head] of [
    ["reorders a negation", reordered],
    ["duplicates a pattern after a negation", duplicated],
    ["removes a negation", ["src/**"]],
    ["adds a new pattern", [...base, "dist/**"]],
  ] as const) {
    await t.test(edit, async () => {
      await commit(cwd, { [config]: { ignorePatterns: head } });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      const json = result.stderr.slice(result.stderr.indexOf('{"change":')).trimEnd();
      assert.deepEqual(JSON.parse(json), { change: ["ignore-order", base, head], reason: "..." });
      if (head === reordered) {
        await commit(cwd, {
          [`${allowlist}/ignores.json`]: {
            change: ["ignore-order", base, head],
            reason: "Exclude generated source files.",
          },
        });
        assert.deepEqual(
          check(cwd),
          applied(
            `${allowlist}/ignores.json`,
            ["ignore-order", base, head],
            "Exclude generated source files.",
          ),
        );
      }
    });
  }
});

void test("allows only removing non-negated ignores while preserving order", async (t) => {
  const cwd = await repository(t, {
    [config]: { ignorePatterns: ["dist/**", "src/**", "!src/keep.ts", "src/tmp/**", "src/**"] },
  });
  await commit(cwd, { [config]: { ignorePatterns: ["src/**", "!src/keep.ts", "src/**"] } });
  assert.deepEqual(check(cwd), quiet);
  await commit(cwd, { [config]: { ignorePatterns: ["!src/keep.ts", "src/**"] } });
  assert.deepEqual(check(cwd), quiet);
});

void test("prints a complete copyable fragment and its destination on one line", async (t) => {
  const cwd = await repository(t, { [config]: { rules: { [protectedRule]: "error" } } });
  await commit(cwd, { [config]: { rules: { [protectedRule]: "warn" } } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^.*new \.json file[^\n]+\n$/u);
  assert.ok(result.stderr.includes(`"${allowlist}/"`));
  const json = result.stderr.slice(result.stderr.indexOf('{"change":')).trimEnd();
  assert.deepEqual(JSON.parse(json), { change: ["rule", protectedRule, "warn"], reason: "..." });
  await commit(cwd, {
    [`${allowlist}/callback.json`]: json.replace('"..."', '"Preserve the published signature."'),
  });
  assert.deepEqual(
    check(cwd),
    applied(
      `${allowlist}/callback.json`,
      ["rule", protectedRule, "warn"],
      "Preserve the published signature.",
    ),
  );
});

void test("a shallow checkout without its base prints a fetch command", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  await commit(cwd, { [config]: { ignorePatterns: ["generated/**"] } });
  const shallow = join(cwd, "shallow");
  git(cwd, "clone", "-q", "--depth", "1", `file://${cwd}`, shallow);
  const result = check(shallow);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^.*git fetch --unshallow[^\n]+\n$/u);
});

void test("a custom config uses the merge base and literal scopes from each snapshot", async (t) => {
  const nested = "lint/project.json";
  const parent = "policy/base.json";
  const root = { extends: ["../policy/base.json", "../policy/other.json"] };
  const first = {
    rules: { [protectedRule]: "error" },
    overrides: [
      { files: ["src/**"], excludeFiles: ["src/api/**"], rules: { [protectedRule]: "off" } },
    ],
  };
  const cwd = await repository(t, {
    [nested]: root,
    [parent]: first,
    "policy/other.json": { rules: { [protectedRule]: "warn" } },
  });
  git(cwd, "switch", "-q", "main");
  await commit(cwd, { "policy/other.json": { rules: { [protectedRule]: "error" } } });
  git(cwd, "switch", "-q", "change");
  await commit(cwd, {
    [parent]: {
      ...first,
      overrides: [{ files: ["src/**"], rules: { [protectedRule]: "off" } }],
    },
  });
  const result = check(join(cwd, "lint"), "--config", nested);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1);
  assert.match(result.stderr, /\["override","eslint\/max-params","off",\["src\/\*\*"\],\[\]\]/u);
});

void test("reports removal of a scoped error and narrowing of scoped guard policy", async (t) => {
  const cwd = await repository(t, {
    [config]: {
      rules: { [guard]: ["error", { rules: ["no-console"] }] },
      overrides: [
        {
          files: ["src/**"],
          rules: {
            "no-console": "error",
            [guard]: ["error", { rules: ["no-console", protectedRule] }],
          },
        },
      ],
    },
  });
  await commit(cwd, {
    [config]: {
      rules: { [guard]: ["error", { rules: ["no-console"] }] },
      overrides: [{ files: ["src/**"], rules: { [guard]: ["error", { rules: ["no-console"] }] } }],
    },
  });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["override","eslint\/no-console","unset",\["src\/\*\*"\],\[\]\]/u);
  assert.match(result.stderr, /\["protected","eslint\/max-params",\["src\/\*\*"\],\[\]\]/u);
  assert.equal(result.stderr.trimEnd().split("\n").length, 3);
});

void test("unavailable extensions are actionable errors", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  await commit(cwd, { [config]: { extends: ["./missing.json"] } });
  const result = check(cwd);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^.*missing\.json.*Restore the tracked JSON file[^\n]*\n$/u);
});

void test("requires per-pattern exceptions for committed ignore files", async (t) => {
  for (const [file, scripts] of [
    [".eslintignore", {}],
    ["lint/ignore.list", { lint: "pnpm exec oxlint --ignore-path lint/ignore.list ." }],
  ] as const) {
    await t.test(file, async (t) => {
      const base = "# fixtures\ndist/\ncoverage/\nbuild/\n";
      const cwd = await repository(t, { [config]: {}, "package.json": { scripts }, [file]: base });
      await commit(cwd, { [file]: "# updated\r\ndist/  \r\nbuild/\r\n\r\n" });
      assert.deepEqual(check(cwd), quiet);
      git(cwd, "reset", "-q", "--hard", "main");

      await commit(cwd, { [file]: `${base}src/\n` });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      const directory = `.swarmready/config-ratchet/${file}`;
      assert.ok(result.stderr.startsWith(JSON.stringify(file)));
      assert.ok(result.stderr.includes(directory));
      assert.equal(result.stderr.trimEnd().split("\n").length, 1);
      const change = ["ignore-line", "src/"];
      assert.ok(result.stderr.includes(JSON.stringify(change)));
      const fragment = `${directory}/fixture.json`;
      const reason = "Exclude vendored fixtures.";
      await commit(cwd, { [fragment]: { change, reason } });
      assert.deepEqual(check(cwd), applied(fragment, change, reason));

      git(cwd, "switch", "-q", "main");
      await commit(cwd, { [file]: `generated/\n${base}` });
      git(cwd, "switch", "-q", "change");
      git(cwd, "rebase", "-q", "main");
      assert.deepEqual(check(cwd), applied(fragment, change, reason));
    });
  }
});

void test("requires per-flag exceptions across root package scripts", async (t) => {
  const manifest = "package.json";
  const base = {
    "lint:types": "oxlint --ignore-pattern 'generated/**' .",
    prep: "echo preparing",
    format: "oxfmt .",
    lint: "pnpm exec oxlint --ignore-path ./lint/old --ignore-pattern 'dist/**' .",
  };
  const cwd = await repository(t, {
    [config]: {},
    [manifest]: JSON.stringify({ scripts: base }, null, 2) + "\n",
  });
  await commit(cwd, {
    [manifest]:
      JSON.stringify(
        {
          scripts: {
            ...base,
            lint: 'pnpm   exec oxlint --ignore-path=./lint/old --ignore-pattern="dist/**" . && echo "oxlint --ignore-pattern example"',
          },
        },
        null,
        2,
      ) + "\n",
  });
  assert.deepEqual(check(cwd), quiet);
  git(cwd, "reset", "-q", "--hard", "main");

  await commit(cwd, {
    [manifest]:
      JSON.stringify(
        {
          scripts: {
            ...base,
            lint: "pnpm exec oxlint --ignore-path=lint/new --ignore-pattern 'dist/**' --ignore-pattern 'src/**' .",
          },
        },
        null,
        2,
      ) + "\n",
  });
  const result = check(cwd);
  const directory = ".swarmready/config-ratchet/package.json";
  const pattern = ["lint-flag-added", "--ignore-pattern", "src/**"];
  const path = ["lint-flag-added", "--ignore-path", "lint/new"];
  assert.equal(result.status, 1, result.stderr);
  const removed = ["lint-flag-removed", "--ignore-path", "./lint/old"];
  for (const change of [pattern, path, removed]) {
    const lines = result.stderr
      .trimEnd()
      .split("\n")
      .filter((line) => line.includes(JSON.stringify(change)));
    assert.equal(lines.length, 1, result.stderr);
    const [line] = lines;
    assert.ok(line !== undefined);
    assert.ok(line.startsWith(JSON.stringify(manifest)));
    assert.ok(line.includes(directory));
  }
  const reason = "Exclude generated source.";
  const pathFragment = `${directory}/path.json`;
  const patternFragment = `${directory}/pattern.json`;
  const removedFragment = `${directory}/removed.json`;
  await commit(cwd, {
    [removedFragment]: { change: removed, reason },
    [pathFragment]: { change: path, reason },
    [patternFragment]: { change: pattern, reason },
  });
  const approved = {
    ...quiet,
    stdout:
      applied(pathFragment, path, reason).stdout +
      applied(patternFragment, pattern, reason).stdout +
      applied(removedFragment, removed, reason).stdout,
  };
  assert.deepEqual(check(cwd), approved);

  git(cwd, "switch", "-q", "main");
  await commit(cwd, {
    [manifest]:
      JSON.stringify(
        {
          scripts: {
            ...base,
            "lint:types": "oxlint --ignore-pattern 'generated/**' --ignore-pattern 'cache/**' .",
          },
        },
        null,
        2,
      ) + "\n",
  });
  git(cwd, "switch", "-q", "change");
  git(cwd, "rebase", "-q", "main");
  assert.deepEqual(check(cwd), approved);
});

void test("reports new ignore sources and a removed negation", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "package.json": { scripts: { lint: "oxlint ." } },
  });
  await commit(cwd, {
    ".eslintignore": "src/**\n!src/keep.ts\n",
    "custom.ignore": "lib/**\n",
    "package.json": {
      scripts: { lint: "oxlint --ignore-path custom.ignore --ignore-pattern 'dist/**' ." },
    },
  });
  const added = check(cwd);
  assert.equal(added.status, 1, added.stderr);
  assert.equal(added.stderr.trimEnd().split("\n").length, 5, added.stderr);
  assert.match(added.stderr, /^"\.eslintignore":.*\["ignore-line","src\/\*\*"\]/mu);
  assert.match(added.stderr, /^"custom\.ignore":.*\["ignore-line","lib\/\*\*"\]/mu);
  assert.match(added.stderr, /\["lint-flag-added","--ignore-path","custom\.ignore"\]/u);
  assert.match(added.stderr, /\["lint-flag-added","--ignore-pattern","dist\/\*\*"\]/u);

  git(cwd, "branch", "-f", "main", "HEAD");
  await commit(cwd, { ".eslintignore": "src/**\n" });
  const removed = check(cwd);
  assert.equal(removed.status, 1, removed.stderr);
  assert.equal(removed.stderr.trimEnd().split("\n").length, 1, removed.stderr);
  assert.match(removed.stderr, /^"\.eslintignore":.*"ignore-line-order"/u);
});

void test("external ignore review detects nested files", async (t) => {
  for (const filename of [".eslintignore", "custom.ignore"]) {
    await t.test(filename, async (t) => {
      const cwd = await repository(t, {
        [config]: {},
        "package.json": { scripts: { lint: "oxlint --ignore-path custom.ignore ." } },
      });
      const file = "src/nested/" + filename;
      await commit(cwd, { [file]: "*\n" });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.startsWith(JSON.stringify(file)));
      const fragment = ".swarmready/config-ratchet/" + file + "/fixtures.json";
      const change = ["ignore-line", "*"];
      const reason = "Exclude the nested fixture directory.";
      await commit(cwd, { [fragment]: { change, reason } });
      assert.deepEqual(check(cwd), applied(fragment, change, reason));
    });
  }
});

void test("external ignore review detects alternate launchers and forwarded flags", async (t) => {
  for (const lint of [
    "env CI=1 oxlint --ignore-pattern 'src/**' .",
    "if true; then oxlint --ignore-pattern 'src/**' .; fi",
    "npm run lint:src -- --ignore-pattern 'src/**'",
    "pnpm run lint:src -- --ignore-pattern 'src/**'",
    "pnpm lint:src --ignore-pattern 'src/**'",
  ]) {
    await t.test(lint, async (t) => {
      const scripts = { lint: "oxlint .", "lint:src": "oxlint ." };
      const cwd = await repository(t, { [config]: {}, "package.json": { scripts } });
      await commit(cwd, { "package.json": { scripts: { ...scripts, lint } } });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /root scripts added --ignore-pattern "src\/\*\*"/u);
      assert.match(result.stderr, /\["lint-flag-added","--ignore-pattern","src\/\*\*"\]/u);
    });
  }
  await t.test("detects the no-ignore switch as a literal flag", async (t) => {
    const cwd = await repository(t, {
      [config]: {},
      "package.json": { scripts: { lint: "oxlint ." } },
    });
    await commit(cwd, { "package.json": { scripts: { lint: "npx -y oxlint --no-ignore ." } } });
    const result = check(cwd);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /\["lint-flag-added","--no-ignore",null\]/u);
  });
  await t.test("changing the launcher keeps the custom file covered", async (t) => {
    const cwd = await repository(t, {
      [config]: {},
      "package.json": { scripts: { lint: "oxlint --ignore-path custom.ignore ." } },
      "custom.ignore": "build/\n",
    });
    await commit(cwd, {
      "package.json": { scripts: { lint: "env CI=1 oxlint --ignore-path custom.ignore ." } },
      "custom.ignore": "build/\nsrc/\n",
    });
    const result = check(cwd);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^"custom\.ignore":.*\["ignore-line","src\/"\][^\n]*\n$/u);
  });
});

void test("external ignore review detects flag removals that activate existing ignores", async (t) => {
  for (const [flag, change] of [
    ["--ignore-path lint.ignore", ["lint-flag-removed", "--ignore-path", "lint.ignore"]],
    ["--no-ignore", ["lint-flag-removed", "--no-ignore", null]],
  ] as const) {
    await t.test(flag, async (t) => {
      const cwd = await repository(t, {
        [config]: {},
        ".eslintignore": "src/\n",
        "lint.ignore": "build/\n",
        "package.json": { scripts: { lint: "oxlint " + flag + " ." } },
      });
      await commit(cwd, { "package.json": { scripts: { lint: "oxlint ." } } });
      const result = check(cwd);
      const fragment = ".swarmready/config-ratchet/package.json/activate.json";
      const reason = "Restore the reviewed default ignore policy.";
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(JSON.stringify(change)));
      await commit(cwd, { [fragment]: { change, reason } });
      assert.deepEqual(check(cwd), applied(fragment, [...change], reason));
    });
  }
});

void test("external ignore review rejects a pre-existing symlinked ignore file", async (t) => {
  for (const file of [".eslintignore", "src/custom.ignore"]) {
    await t.test(file, async (t) => {
      const cwd = await repository(t, {
        [config]: {},
        "package.json": { scripts: { lint: "oxlint --ignore-path custom.ignore ." } },
        "actual.ignore": "build/\n",
      });
      await mkdir(dirname(join(cwd, file)), { recursive: true });
      await symlink(file.includes("/") ? "../actual.ignore" : "actual.ignore", join(cwd, file));
      await commit(cwd, {});
      git(cwd, "branch", "-f", "main", "HEAD");
      await commit(cwd, { "actual.ignore": "build/\nsrc/\n" });
      const result = check(cwd);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(JSON.stringify(file)));
      assert.match(result.stderr, /Commit the ignore patterns directly at this path[^\n]*\n$/u);
    });
  }
});

void test("external ignore review tolerates a broken base or unchanged manifest", async (t) => {
  for (const kind of ["invalid JSON", "symlink"]) {
    await t.test(kind, async (t) => {
      const cwd = await repository(t, { [config]: {}, "manifest.json": {} });
      if (kind === "symlink") await symlink("manifest.json", join(cwd, "package.json"));
      else await writeFile(join(cwd, "package.json"), '{"scripts":');
      await commit(cwd, {});
      git(cwd, "branch", "-f", "main", "HEAD");
      await commit(cwd, { "README.md": "# Fixture\n" });
      const unchanged = check(cwd);
      if (kind === "symlink") await rm(join(cwd, "package.json"));
      await commit(cwd, { "package.json": { scripts: { lint: "oxlint ." } } });
      const repaired = check(cwd);
      assert.deepEqual({ unchanged, repaired }, { unchanged: quiet, repaired: quiet });
    });
  }
  const cwd = await repository(t, { [config]: {}, "package.json": {} });
  await commit(cwd, { "package.json": "{" });
  const broken = check(cwd);
  assert.equal(broken.status, 2, broken.stderr);
  assert.match(broken.stderr, /"package\.json": invalid JSON object/u);
});

void test("root flag multiset detects flags independent of the script launcher", async (t) => {
  for (const launcher of ["npm -s run x", "node --run x"]) {
    await t.test(launcher, async (t) => {
      const cwd = await repository(t, {
        [config]: {},
        "package.json": { scripts: { lint: "npm run x", x: "oxlint ." } },
      });
      await commit(cwd, {
        "package.json": {
          scripts: { lint: launcher + " -- --ignore-pattern src/**", x: "oxlint ." },
        },
      });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /\["lint-flag-added","--ignore-pattern","src\/\*\*"\]/u);
    });
  }
});

void test("root flag multiset detects flags removed with a deleted script", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "package.json": { scripts: { lint: "npm run x", x: "oxlint --no-ignore ." } },
  });
  await commit(cwd, { "package.json": { scripts: { lint: "oxlint ." } } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["lint-flag-removed","--no-ignore",null\]/u);
});

void test("root flag multiset preserves the raw ignore-path value", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "lint.ignore": "src/\n",
    "package.json": { scripts: { lint: "oxlint --ignore-path ./lint.ignore ." } },
  });
  await commit(cwd, {
    "package.json": { scripts: { lint: "oxlint --ignore-path lint.ignore ." } },
  });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["lint-flag-added","--ignore-path","lint\.ignore"\]/u);
  assert.match(result.stderr, /\["lint-flag-removed","--ignore-path","\.\/lint\.ignore"\]/u);
});

void test("root flag multiset detects disabling nested config discovery", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "package.json": { scripts: { lint: "oxlint ." } },
  });
  await commit(cwd, { "package.json": { scripts: { lint: "oxlint --disable-nested-config ." } } });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /\["lint-flag-added","--disable-nested-config",null\]/u);
});

void test("root flag multiset ignores an Oxlint mention without an ignore flag", async (t) => {
  const cwd = await repository(t, { [config]: {}, "package.json": {} });
  await commit(cwd, { "package.json": { scripts: { about: "echo oxlint" } } });
  assert.deepEqual(check(cwd), quiet);
});

void test("root flag multiset counts duplicate flags and ignores script renames", async (t) => {
  const flag = "oxlint --ignore-pattern src/** .";
  const cwd = await repository(t, {
    [config]: {},
    "package.json": { scripts: { lint: flag } },
  });
  await commit(cwd, { "package.json": { scripts: { renamed: flag } } });
  assert.deepEqual(check(cwd), quiet);

  await commit(cwd, { "package.json": { scripts: { renamed: flag, duplicate: flag } } });
  const added = check(cwd);
  assert.equal(added.status, 1, added.stderr);
  assert.match(added.stderr, /\["lint-flag-added","--ignore-pattern","src\/\*\*"\]/u);
  git(cwd, "branch", "-f", "main", "HEAD");
  await commit(cwd, { "package.json": { scripts: { renamed: flag } } });
  const removed = check(cwd);
  assert.equal(removed.status, 1, removed.stderr);
  assert.match(removed.stderr, /\["lint-flag-removed","--ignore-pattern","src\/\*\*"\]/u);
});

void test("root flag multiset tracks ignore files named by other tools", async (t) => {
  const cwd = await repository(t, {
    [config]: {},
    "package.json": { scripts: { format: "prettier --ignore-path .prettierignore ." } },
    "nested/.prettierignore": "build/\n",
  });
  await commit(cwd, { "nested/.prettierignore": "build/\nsrc/\n" });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^"nested\/\.prettierignore":.*\["ignore-line","src\/"\]/u);
});

void test("both invocations agree with each other and with the --json envelope", async (t) => {
  const cwd = await repository(t, {
    [config]: { rules: { [protectedRule]: "error", complexity: "error" } },
  });
  const base = { schema: 1, command: "swarmready config-ratchet", warnings: [] };
  for (const { name, command } of invocations) {
    assert.deepEqual(
      runCommand(process.execPath, [...command, "--base", "main"], cwd),
      quiet,
      name,
    );
    assert.deepEqual(envelope(cwd, command, "--base", "main"), {
      ...base,
      status: 0,
      ok: true,
      data: { regressions: [], applied: [] },
      error: null,
    });
  }

  const file = `${allowlist}/params.json`;
  const change = ["rule", protectedRule, "warn"];
  const reason = "Migrate callers first.";
  await commit(cwd, {
    [config]: { rules: { [protectedRule]: "warn", complexity: "off" } },
    [file]: { change, reason },
  });
  const legacy =
    `".oxlintrc.json": swarmready-config-ratchet: rules["eslint/complexity"] changed from error to off. ` +
    `Restore the policy or put the exception in reviewed configuration by adding a new .json file under "${allowlist}/". ` +
    `Replace "..." with your reason in {"change":["rule","eslint/complexity","off"],"reason":"..."}\n`;
  for (const { name, command } of invocations) {
    assert.deepEqual(
      runCommand(process.execPath, [...command, "--base", "main"], cwd),
      { status: 1, stdout: applied(file, change, reason).stdout, stderr: legacy },
      name,
    );
    const { error, ...rest } = envelope(cwd, command, "--base", "main");
    assert.deepEqual(rest, {
      ...base,
      status: 1,
      ok: false,
      data: {
        regressions: [
          {
            config,
            change: ["rule", "eslint/complexity", "off"],
            description: 'rules["eslint/complexity"] changed from error to off',
            exceptionDirectory: `${allowlist}/`,
          },
        ],
        applied: [{ fragment: file, change, reason }],
      },
    });
    assert.equal(error?.code, "CONFIG_RATCHET_REGRESSION");
    assert.equal(error.message, "1 unapproved Oxlint policy regression.");
    assert.match(error.nextAction, /restore the policy or add a new \.json file/u);
  }
});

void test("usage and setup errors are one line, or an envelope with --json", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  for (const { name, command } of invocations) {
    for (const [args, code, message] of [
      [[], "CONFIG_RATCHET_USAGE", /^Usage: swarmready-config-ratchet --base <target-ref> \[/u],
      [["--base", ""], "CONFIG_RATCHET_USAGE", /^Usage: /u],
      [["--bogus"], "CONFIG_RATCHET_USAGE", /^Unknown option '--bogus'/u],
      [["--base", "-h"], "CONFIG_RATCHET_USAGE", /^Option '--base[^\n]* argument is ambiguous/u],
      [
        ["--base", "main", "--config", "../x.json"],
        "CONFIG_RATCHET_CONFIG",
        /^"\.\.\/x\.json" must be a repository-relative/u,
      ],
      [
        ["--base", "main", "--config", "absent.json"],
        "CONFIG_RATCHET_CONFIG",
        /^"absent\.json" is missing at HEAD\. Restore/u,
      ],
      [
        ["--base", "absent"],
        "CONFIG_RATCHET_CONFIG",
        /^Cannot find the merge base for --base "absent"\. Run git fetch origin /u,
      ],
    ] as const) {
      const label = `${name} ${args.join(" ")}`;
      const human = runCommand(process.execPath, [...command, ...args], cwd);
      assert.equal(human.status, 2, label);
      assert.equal(human.stdout, "", label);
      const line =
        /^swarmready-config-ratchet: ([^\n]+) Run swarmready-config-ratchet --help for options\.\n$/u.exec(
          human.stderr,
        )?.[1];
      assert.match(line ?? "", message, `${label}: ${human.stderr}`);
      const json = envelope(cwd, command, ...args);
      assert.equal(json.status, 2, label);
      assert.deepEqual(json.error, {
        code,
        message: line,
        nextAction: "Run swarmready-config-ratchet --help for options.",
      });
    }
  }
});

void test("help never collides with a flag value", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  for (const { name, command } of invocations) {
    for (const flag of ["-h", "--help"]) {
      const help = envelope(cwd, command, flag);
      assert.equal(help.status, 0, name);
      assert.equal(help.command, "swarmready help config-ratchet");
    }
    const json = envelope(cwd, command, "--json", "--help");
    assert.equal(json.status, 0, name);
    assert.equal(json.command, "swarmready help config-ratchet");
    // A help flag in a value position is a usage error, not a help request.
    for (const args of [
      ["--base", "--help"],
      ["--base", "main", "--config", "--help"],
      ["--base", "-h"],
      ["--base", "--", "--help"],
    ]) {
      const result = envelope(cwd, command, ...args);
      assert.equal(result.status, 2, `${name} ${args.join(" ")}`);
      assert.equal(result.error?.code, "CONFIG_RATCHET_USAGE");
      assert.equal(result.command, "swarmready config-ratchet");
    }
    const jsonFirst = envelope(cwd, command, "--json", "--base", "--", "--help");
    assert.equal(jsonFirst.status, 2, name);
    assert.equal(jsonFirst.error?.code, "CONFIG_RATCHET_USAGE");
    const afterEnd = envelope(cwd, command, "--", "--help");
    assert.equal(afterEnd.status, 2, name);
    assert.equal(afterEnd.error?.code, "CONFIG_RATCHET_USAGE");
    assert.deepEqual(runCommand(process.execPath, [...command, "--base", "main", "-h"], cwd), {
      status: 0,
      stdout:
        "Usage: swarmready-config-ratchet --base <target-ref> [--config <repo-relative-json-path>]\n",
      stderr: "",
    });
    git(cwd, "tag", "-f", "h");
    assert.deepEqual(runCommand(process.execPath, [...command, "--base", "h"], cwd), quiet);
  }
});

void test("a setup error after a finding keeps the finding", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  await commit(cwd, {
    ".eslintignore": "src/\n",
    "package.json": {},
    ".swarmready/config-ratchet/.oxlintrc.json/bad.json": { change: "x" },
  });
  const result = check(cwd);
  assert.equal(result.status, 2, result.stderr);
  const lines = result.stderr.trimEnd().split("\n");
  assert.equal(lines.length, 2, result.stderr);
  assert.match(lines[0] ?? "", /^"\.eslintignore":/u);
  assert.match(lines[1] ?? "", /^swarmready-config-ratchet: .*must contain a change array/u);
});

void test("redacts URL credentials and escapes controls without losing valid paths", async (t) => {
  const secret = "s3cret";
  const url = `https://user:${secret}@host/policy.json`;
  const cwd = await repository(t, { [config]: {} });
  const outputs = (...args: string[]) =>
    invocations.flatMap(({ command }) => [
      runCommand(process.execPath, [...command, ...args], cwd),
      runCommand(process.execPath, [...command, ...args, "--json"], cwd),
    ]);
  const clean = (results: ReturnType<typeof outputs>, status: number) => {
    for (const result of results) {
      const text = result.stdout + result.stderr;
      assert.equal(result.status, status, text);
      assert.ok(!text.includes(secret), text);
      assert.match(text, /<redacted-url>/u);
      assert.match(text, /^[^\p{Cc}\u2028\u2029]+\n$/u);
    }
  };
  clean(outputs("--base", url), 2);
  clean(outputs("--base", "main", "--config", url), 2);
  clean(outputs(`--${url}`), 2);
  clean(outputs(url), 2);
  // posix.normalize collapses the slashes of an extends URL.
  await commit(cwd, { [config]: { extends: [url] } });
  clean(outputs("--base", "main"), 2);
  await commit(cwd, { [config]: { ignorePatterns: [`${url}\u009b31m`] } });
  clean(outputs("--base", "main"), 1);

  // A URL and an "@" in different values are not credentials.
  const scoped = "packages/@scope/a:b\u009b31m.json/.oxlintrc.json";
  const options = { paths: [{ name: "https://esm.invalid", message: "Use @scope/pkg." }] };
  const rule = "eslint/no-restricted-imports";
  await commit(cwd, { [config]: {}, [scoped]: { rules: { [rule]: ["error", options] } } });
  const change = ["options", rule, [], [options]];
  for (const { command } of invocations) {
    const human = runCommand(process.execPath, [...command, "--base", "main"], cwd);
    assert.equal(human.status, 1, human.stderr);
    assert.ok(human.stderr.startsWith('"packages/@scope/a:b\\u009b31m.json/.oxlintrc.json": '));
    assert.match(human.stderr, /^[^\p{Cc}\u2028\u2029]+\n$/u);
    const json = human.stderr.slice(human.stderr.indexOf('{"change":'));
    assert.deepEqual(JSON.parse(json), { change, reason: "..." });
    const { data } = envelope(cwd, command, "--base", "main");
    assert.equal(data.regressions[0]?.config, scoped);
    assert.deepEqual(data.regressions[0].change, change);
  }
});

void test("redacts passwords that follow a space in an applied reason", async (t) => {
  const cwd = await repository(t, { [config]: { rules: { complexity: "error" } } });
  const redacted = [
    "https://user name:fixture-password@host",
    "https://user:123 fixture-password@host",
    "https://user:123 @host",
    "https://user:123  @host",
    "https://user:s3cret @host",
    "https://[alice]:fixture:123 @host",
    "https://alice:fixture@part trailing-secret @host",
    "http\u017f://fixture-token@host",
    "https://user:s3cret%20word@host",
    "https://user:s3cret\n@host",
    "https://user:s3cret\t@host",
    "https://user:s3cret\u0007@host",
    "https://user\n:pass@host",
    "http:\t//user:pass@host",
    "https:\\\\user:s3cret@host",
    "https://user:123 word @host",
    "https://user:123 contact: a@b",
    "https://example.org:8080 for @scope/pkg",
    "https://example.org then contact: user@host",
    "https://[::1]:8080 for @scope/pkg",
  ].map((url) => [`See ${url}`, "See <redacted-url>"] as const);
  const intact = [
    "See https://example.org for @scope/pkg",
    "See https://example.org @scope/pkg",
    "See https://example.org @team",
    "See https://example.org (owner @team)",
    "https://example.org/path @scope/pkg",
    "See https://example.org then contact user@host",
  ].map((reason) => [reason, reason] as const);
  const prose = [
    "See https://example.org for https://user:pass@host",
    "See https://example.org for <redacted-url>",
  ] as const;
  await commit(cwd, { [config]: { rules: { complexity: "off" } } });
  for (const [reason, expected] of [...redacted, ...intact, prose]) {
    await commit(cwd, {
      ".swarmready/config-ratchet/.oxlintrc.json/a.json": {
        change: ["rule", "eslint/complexity", "off"],
        reason,
      },
    });
    const { data, status } = envelope(cwd, [alias], "--base", "main");
    assert.equal(status, 0, reason);
    assert.equal(data.applied[0]?.reason, expected, reason);
  }
});

void test("resolves every bundled preset without node_modules", async (t) => {
  for (const [preset, rule] of [
    ["base", "import/no-cycle"],
    ["node-cli", "import/no-cycle"],
    ["strict", "eslint/eqeqeq"],
  ] as const) {
    await t.test(preset, async (t) => {
      const extended = [`./node_modules/@swarm-ax/swarmready/presets/${preset}.json`];
      const rules = { [guard]: ["error", { rules: [rule] }] };
      const cwd = await repository(t, { [config]: { extends: extended, rules } });
      await commit(cwd, { [config]: { rules } });
      const result = check(cwd);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(JSON.stringify(["rule", rule, "unset"])), result.stderr);
    });
  }
  const cwd = await repository(t, { [config]: {} });
  await commit(cwd, {
    [config]: { extends: ["./node_modules/@swarm-ax/swarmready/presets/other.json"] },
  });
  assert.match(check(cwd).stderr, /other\.json": missing extends target/u);
});

const executableExtensions = ["ts", "mts", "cts", "js", "mjs", "cjs"];
const executableSource = "export default {};\n";

function unexecutable(file: string): string {
  return `${JSON.stringify(file)}: swarmready-config-ratchet does not execute JS/TS configs from untrusted revisions. Migrate to .oxlintrc.json or .oxlintrc.jsonc, or keep the static policy in a tracked JSON file that oxlint.config.ts imports, pass --config <policy.json>, and protect oxlint.config.ts with CODEOWNERS.`;
}

function assertSetupError(cwd: string, message: string, ...args: string[]): void {
  for (const { name, command } of invocations) {
    const label = `${name} ${args.join(" ")}`;
    assert.deepEqual(
      runCommand(process.execPath, [...command, "--base", "main", ...args], cwd),
      {
        status: 2,
        stdout: "",
        stderr: `swarmready-config-ratchet: ${message} Run swarmready-config-ratchet --help for options.\n`,
      },
      label,
    );
    const json = envelope(cwd, command, "--base", "main", ...args);
    assert.equal(json.status, 2, label);
    assert.deepEqual(json.error, {
      code: "CONFIG_RATCHET_CONFIG",
      message,
      nextAction: "Run swarmready-config-ratchet --help for options.",
    });
  }
}

/** The one regression each executable path at HEAD must produce, in both output forms. */
function assertExecutableRegressions(cwd: string, files: string[], ...args: string[]): void {
  const human = check(cwd, ...args);
  assert.equal(human.status, 1, human.stderr);
  assert.equal(human.stdout, "");
  const lines = human.stderr.trimEnd().split("\n");
  assert.equal(lines.length, files.length, human.stderr);
  for (const { command } of invocations) {
    const { status, data, error } = envelope(cwd, command, "--base", "main", ...args);
    assert.equal(status, 1);
    assert.equal(error?.code, "CONFIG_RATCHET_REGRESSION");
    assert.deepEqual(
      data.regressions.map(({ config, change, exceptionDirectory }) => ({
        config,
        kind: change[0],
        file: change[1],
        exceptionDirectory,
      })),
      files.map((file) => ({
        config: file,
        kind: "executable-config",
        file,
        exceptionDirectory: `.swarmready/config-ratchet/${file}/`,
      })),
    );
  }
  for (const [index, file] of files.entries()) {
    assert.equal(lines[index]?.indexOf(`${JSON.stringify(file)}: `), 0, human.stderr);
    assert.match(lines[index] ?? "", /tracked JSON.*CODEOWNERS/u);
  }
}

void test("an executable --config fails closed and names both alternatives", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  for (const extension of executableExtensions) {
    const file = `oxlint.config.${extension}`;
    // The path is rejected by name, so it need not exist.
    assertSetupError(cwd, unexecutable(file), "--config", file);
  }
  assertSetupError(cwd, unexecutable("tools/lint.mjs"), "--config", "tools/lint.mjs");
  for (const file of ["oxlint.config.ts/", "oxlint.config.ts/."]) {
    assertSetupError(cwd, unexecutable(file), "--config", file);
  }
  for (const file of ["oxlint.policy.json/", "oxlint.policy.jsonc/", "oxlint.config.tsx/."]) {
    const message = `${JSON.stringify(file)} must be a repository-relative .json or .jsonc path. Use a tracked config inside the checkout.`;
    assertSetupError(cwd, message, "--config", file);
  }
});

void test("an omitted --config names the executable root config instead of a missing JSON", async (t) => {
  for (const extension of executableExtensions) {
    const file = `oxlint.config.${extension}`;
    const cwd = await repository(t, { [file]: executableSource });
    assertSetupError(cwd, unexecutable(file));
  }
});

void test("the missing .oxlintrc.json message is unchanged without a root executable config", async (t) => {
  const missing =
    '".oxlintrc.json" is missing at HEAD. Restore the tracked Oxlint config or correct --config.';
  const cwd = await repository(t, {
    "app/oxlint.config.ts": executableSource,
    "Oxlint.config.ts": executableSource,
    "oxlint.config.tsx": executableSource,
  });
  assertSetupError(cwd, missing);
  await commit(cwd, { "oxlint.config.ts": executableSource });
  // An explicit --config is a path to correct, not discovery.
  assertSetupError(cwd, missing, "--config", config);
});

void test("an untouched executable config passes silently with a tracked JSON policy", async (t) => {
  const cwd = await repository(t, {
    "oxlint.config.ts": executableSource,
    "apps/web/oxlint.config.ts": executableSource,
    "oxlint.policy.json": { rules: { [protectedRule]: "error" } },
  });
  assert.deepEqual(check(cwd, "--config", "oxlint.policy.json"), quiet);
  await commit(cwd, { "src/a.ts": "export {};\n", "package.json": {} });
  assert.deepEqual(check(cwd, "--config", "oxlint.policy.json"), quiet);
});

void test("adding a root or nested executable config needs a content-bound exception", async (t) => {
  const cwd = await repository(t, { [config]: {} });
  const nested = "apps/web/oxlint.config.ts";
  await commit(cwd, { [nested]: executableSource });
  assertExecutableRegressions(cwd, [nested]);
  await commit(cwd, { "oxlint.config.cjs": "module.exports = {};\n" });
  assertExecutableRegressions(cwd, [nested, "oxlint.config.cjs"]);

  await rm(join(cwd, "oxlint.config.cjs"));
  git(cwd, "commit", "-qam", "remove root config");
  const { data } = envelope(cwd, [alias], "--base", "main");
  const change = data.regressions[0]?.change;
  assert.ok(change !== undefined);
  const fragment = `.swarmready/config-ratchet/${nested}/web.json`;
  await commit(cwd, { [fragment]: { change, reason: "Owners reviewed this file." } });
  assert.deepEqual(check(cwd), applied(fragment, change, "Owners reviewed this file."));

  // Editing the file afterwards voids the approval.
  await commit(cwd, { [nested]: "export default { rules: {} };\n" });
  assertExecutableRegressions(cwd, [nested]);
});

void test("an exception is bound to the reviewed Git mode as well as the blob", async (t) => {
  const file = "oxlint.config.ts";
  const policy = "oxlint.policy.json";
  const cwd = await repository(t, { [policy]: {} });
  await commit(cwd, { [file]: executableSource });
  const { data } = envelope(cwd, [alias], "--base", "main", "--config", policy);
  const change = data.regressions[0]?.change;
  assert.ok(change !== undefined);
  const oid = runCommand("git", ["rev-parse", `HEAD:${file}`], cwd).stdout.trim();
  assert.deepEqual(change, ["executable-config", file, "100644", oid]);
  const fragment = `.swarmready/config-ratchet/${file}/loader.json`;
  await commit(cwd, { [fragment]: { change, reason: "Owners reviewed this file." } });
  const approved = applied(fragment, change, "Owners reviewed this file.");
  assert.deepEqual(check(cwd, "--config", policy), approved);

  for (const mode of ["100755", "120000"]) {
    git(cwd, "update-index", "--cacheinfo", `${mode},${oid},${file}`);
    git(cwd, "commit", "-qm", mode);
    assert.equal(runCommand("git", ["rev-parse", `HEAD:${file}`], cwd).stdout.trim(), oid);
    assertExecutableRegressions(cwd, [file], "--config", policy);
  }

  git(cwd, "update-index", "--cacheinfo", `100644,${oid},${file}`);
  git(cwd, "commit", "-qm", "restore");
  assert.deepEqual(check(cwd, "--config", policy), approved);
});

void test("modifying, renaming into, or retyping an executable config fails closed", async (t) => {
  const file = "oxlint.config.mts";
  const policy = "oxlint.policy.json";
  const cases: [string, Files, (cwd: string) => Promise<void>][] = [
    [
      "modify",
      { [file]: executableSource },
      (cwd) => commit(cwd, { [file]: "export default { rules: {} };\n" }),
    ],
    [
      "rename",
      { "lint.mts": executableSource },
      async (cwd) => {
        git(cwd, "mv", "lint.mts", file);
        git(cwd, "commit", "-qm", "rename");
      },
    ],
    [
      "symlink",
      { [file]: executableSource, "lint.mts": executableSource },
      async (cwd) => {
        await rm(join(cwd, file));
        await symlink("lint.mts", join(cwd, file));
        git(cwd, "commit", "-qam", "symlink");
      },
    ],
  ];
  for (const [name, files, change] of cases) {
    await t.test(name, async (t) => {
      const cwd = await repository(t, { [policy]: {}, ...files });
      await change(cwd);
      assertExecutableRegressions(cwd, [file], "--config", policy);
    });
  }
});

void test("an executable config path with control characters stays on one line", async (t) => {
  const file = "odd\n\u2028dir/oxlint.config.js";
  const cwd = await repository(t, { [config]: {} });
  await commit(cwd, { [file]: executableSource });
  const result = check(cwd);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^"odd\\n\\u2028dir\/oxlint\.config\.js": [^\n\u2028]+\n$/u);
});

void test("migrating from an executable config to JSON needs no approval", async (t) => {
  const cwd = await repository(t, { "oxlint.config.ts": executableSource });
  await rm(join(cwd, "oxlint.config.ts"));
  await commit(cwd, { [config]: { rules: { [protectedRule]: "error" } } });
  assert.deepEqual(check(cwd), quiet);
});
