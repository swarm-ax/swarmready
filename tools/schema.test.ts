import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import fc from "fast-check";

import { syncPolicyData, syncPresets } from "./presets.ts";
import { checkSchema, readCatalog, validateRule } from "./schema.ts";

const validRule = `---
id: typescript/no-console
kind: lint
verdict: adopt
applies-to: [typescript]
blocking: true
---

## Agent failure it prevents
Agents leave debug output.

## Configuration
Enable the rule.

\`\`\`json oxlint
{"rule":"error"}
\`\`\`

## Message contract
Use the project logger.

## Evidence
https://example.com/guide

## Cost
Measured 3 violations and 2 ms runtime.

## Exceptions
Allow temporary local debugging.
`;

async function tempDir(t: TestContext, prefix = "swarmready-check-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

await test("accepts a valid rule and path", () => {
  assert.deepEqual(validateRule(validRule, "rules/typescript/no-console.md").errors, []);
});

await test("accepts an optional Bypass section after Exceptions", () => {
  const withBypass = `${validRule}\n## Bypass\nExercise the guarded behavior.\n`;
  assert.deepEqual(validateRule(withBypass, "rules/typescript/no-console.md").errors, []);
});

await test("rejects a level-three Bypass heading with an actionable diagnostic", () => {
  const rule = `${validRule}\n### Bypass\nExercise the guarded behavior.\n`;
  const errors = validateRule(rule, "rules/typescript/no-console.md").errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /Use ## Bypass/u);
});

await test("rejects an empty Bypass section for any verdict", () => {
  for (const verdict of ["adopt", "discourage", "avoid"]) {
    const rule = `${validRule.replace("verdict: adopt", `verdict: ${verdict}`)}\n## Bypass\n`;
    assert.match(
      validateRule(rule, "rules/typescript/no-console.md").errors.join("\n"),
      /Bypass section must be non-empty/u,
    );
  }
});

await test("ignores level-three Bypass examples in fenced code", () => {
  const rule = `${validRule}\n\`\`\`md\n### Bypass\n\`\`\`\n`;
  assert.deepEqual(validateRule(rule, "rules/typescript/no-console.md").errors, []);
});

await test("accepts issue, pull request, and commit hash evidence references", () => {
  for (const reference of ["PR #12", "#12", "commit 1a2b3c4"]) {
    const rule = validRule.replace("https://example.com/guide", reference);
    assert.deepEqual(validateRule(rule, "rules/typescript/no-console.md").errors, [], reference);
  }
});

const badRules: [string, string, string, RegExp][] = [
  ["path format", validRule, "rules/TypeScript/no-console.md", /rule path must be/u],
  [
    "frontmatter delimiter",
    validRule.replace(/^---/u, "+++"),
    "rules/typescript/no-console.md",
    /missing opening frontmatter/u,
  ],
  [
    "flat entry format",
    validRule.replace("id: typescript/no-console", "  id: typescript/no-console"),
    "rules/typescript/no-console.md",
    /flat key: value/u,
  ],
  [
    "duplicate key",
    validRule.replace("blocking: true", "blocking: true\nblocking: false"),
    "rules/typescript/no-console.md",
    /duplicate frontmatter key/u,
  ],
  [
    "unknown key",
    validRule.replace("blocking: true", "blocking: true\nowner: team"),
    "rules/typescript/no-console.md",
    /unknown frontmatter key/u,
  ],
  [
    "missing kind",
    validRule.replace("kind: lint\n", ""),
    "rules/typescript/no-console.md",
    /missing required frontmatter key kind/u,
  ],
  [
    "invalid kind",
    validRule.replace("kind: lint", "kind: guideline"),
    "rules/typescript/no-console.md",
    /kind must be lint, check, ci, or template/u,
  ],
  [
    "empty kind",
    validRule.replace("kind: lint", "kind:"),
    "rules/typescript/no-console.md",
    /kind must be lint, check, ci, or template/u,
  ],
  [
    "required key",
    validRule.replace("blocking: true\n", ""),
    "rules/typescript/no-console.md",
    /missing required frontmatter key blocking/u,
  ],
  [
    "id/path match",
    validRule.replace("id: typescript/no-console", "id: typescript/no-debug"),
    "rules/typescript/no-console.md",
    /id must match path/u,
  ],
  [
    "verdict enum",
    validRule.replace("verdict: adopt", "verdict: allow"),
    "rules/typescript/no-console.md",
    /verdict must be/u,
  ],
  [
    "flow list",
    validRule.replace("applies-to: [typescript]", "applies-to: typescript"),
    "rules/typescript/no-console.md",
    /non-empty flow list/u,
  ],
  [
    "blocking enum",
    validRule.replace("blocking: true", "blocking: yes"),
    "rules/typescript/no-console.md",
    /blocking must be/u,
  ],
  [
    "status enum",
    validRule.replace("blocking: true", "blocking: true\nstatus: active"),
    "rules/typescript/no-console.md",
    /status only supports/u,
  ],
  [
    "unexpected section",
    validRule.replace("## Exceptions", "## Other\nStuff\n\n## Exceptions"),
    "rules/typescript/no-console.md",
    /unexpected level-two heading/u,
  ],
  [
    "duplicate optional section",
    `${validRule}\n## Bypass\nFirst.\n\n## Bypass\nSecond.\n`,
    "rules/typescript/no-console.md",
    /section Bypass must appear at most once/u,
  ],
  [
    "optional section order",
    validRule.replace("## Exceptions", "## Bypass\nExercise the guard.\n\n## Exceptions"),
    "rules/typescript/no-console.md",
    /out of order/u,
  ],
  [
    "missing section",
    validRule.replace("## Configuration\nEnable the rule.\n\n", ""),
    "rules/typescript/no-console.md",
    /section Configuration must appear exactly once/u,
  ],
  [
    "duplicate section",
    validRule.replace("## Configuration", "## Agent failure it prevents\nMore\n\n## Configuration"),
    "rules/typescript/no-console.md",
    /must appear exactly once/u,
  ],
  [
    "section order",
    validRule
      .replace(
        "## Configuration",
        "## Message contract\nUse the project logger.\n\n## Configuration",
      )
      .replace("## Message contract\nUse the project logger.\n\n## Evidence", "## Evidence"),
    "rules/typescript/no-console.md",
    /out of order/u,
  ],
  [
    "missing Oxlint settings",
    validRule.replace("json oxlint", "json"),
    "rules/typescript/no-console.md",
    /missing or invalid Oxlint preset configuration/u,
  ],
  [
    "invalid Oxlint settings",
    validRule.replace('"rule":"error"', '"rule":"off"'),
    "rules/typescript/no-console.md",
    /missing or invalid Oxlint preset configuration/u,
  ],
  [
    "empty evidence",
    validRule.replace("https://example.com/guide", ""),
    "rules/typescript/no-console.md",
    /Evidence section must be non-empty/u,
  ],
  [
    "evidence reference",
    validRule.replace("https://example.com/guide", "A study supports this."),
    "rules/typescript/no-console.md",
    /Evidence must contain a link/u,
  ],
  [
    "bare commit word",
    validRule.replace("https://example.com/guide", "The commit supports this."),
    "rules/typescript/no-console.md",
    /Evidence must contain a link/u,
  ],
  [
    "empty cost",
    validRule.replace("Measured 3 violations and 2 ms runtime.", ""),
    "rules/typescript/no-console.md",
    /Cost section must be non-empty/u,
  ],
];

for (const [name, content, pathname, diagnostic] of badRules) {
  await test(`reports schema error: ${name}`, () => {
    assert.match(validateRule(content, pathname).errors.join("\n"), diagnostic);
  });
}

await test("reports duplicate ids across rule files", async (t) => {
  const root = await tempDir(t);
  await mkdir(path.join(root, "rules/typescript"), { recursive: true });
  await writeFile(path.join(root, "rules/typescript/one.md"), validRule);
  await writeFile(path.join(root, "rules/typescript/two.md"), validRule);
  assert.match((await checkSchema(root)).join("\n"), /duplicate rule id typescript\/no-console/u);
});

await test("fenced headings do not count, and fenced Evidence and Cost content is non-empty", () => {
  const content = validRule
    .replace(
      "## Configuration\nEnable the rule.",
      "## Configuration\nEnable the rule.\n\n~~~md\n## Cost\n## Extra\n~~~",
    )
    .replace("https://example.com/guide", "```text\nhttps://example.com/guide\n## Exceptions\n```")
    .replace(
      "Measured 3 violations and 2 ms runtime.",
      "```text\nMeasured 3 violations and 2 ms runtime.\n```",
    );
  assert.deepEqual(validateRule(content, "rules/typescript/no-console.md").errors, []);
});

await test("schema scan ignores rules/_template.md", async (t) => {
  const root = await tempDir(t);
  await mkdir(path.join(root, "rules"), { recursive: true });
  await writeFile(path.join(root, "rules/_template.md"), "not a rule");
  assert.deepEqual(await checkSchema(root), []);
});

await test("schema scan fails when rules/ is missing", async (t) => {
  const root = await tempDir(t, "swarmready-no-rules-");
  await assert.rejects(checkSchema(root), /rules\/ directory is missing/u);
});

await test("valid frontmatter preserves the rule ID across line endings", () => {
  const slug = fc.stringMatching(/^[a-z]{1,16}(?:-[a-z]{1,8}){0,2}$/u);
  fc.assert(
    fc.property(slug, slug, fc.constantFrom("\n", "\r\n"), (namespace, name, newline) => {
      const id = `${namespace}/${name}`;
      const content = validRule
        .replace("typescript/no-console", id)
        .replace("verdict: adopt", "verdict: discourage")
        .replaceAll("\n", newline);
      const result = validateRule(content, `rules/${id}.md`);
      assert.deepEqual(result.errors, []);
      assert.equal(result.id, id);
    }),
    { seed: 20261213 },
  );
});

await test("requires preset configuration for native plugins listed by installed Oxlint", () => {
  for (const id of ["promise/no-return-wrap", "jsx-a11y/alt-text"]) {
    const rule = validRule.replace("typescript/no-console", id);
    const pathname = `rules/${id}.md`;
    assert.deepEqual(validateRule(rule, pathname).errors, []);
    const { errors } = validateRule(rule.replace("json oxlint", "json"), pathname);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /Add one fenced json oxlint block/u);
  }
});

await test("rejects an unknown namespace in an adopted lint entry", () => {
  const id = "promsie/no-return-wrap";
  const { errors } = validateRule(validRule.replace("typescript/no-console", id), `rules/${id}.md`);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /unknown Oxlint namespace promsie.*LintPluginOptionsSchema/u);
});

await test("includes JavaScript Node rules in the Node presets", async (t) => {
  const root = await tempDir(t);
  const id = "promise/no-return-wrap";
  await mkdir(path.join(root, "rules/promise"), { recursive: true });
  await writeFile(
    path.join(root, `rules/${id}.md`),
    validRule.replace("typescript/no-console", id).replace("[typescript]", "[javascript, node]"),
  );
  const { errors, presets } = await readCatalog(root);
  assert.deepEqual(errors, []);
  assert.deepEqual(await syncPresets(root, presets, true), []);
  for (const name of ["base", "node-cli", "node-cli.source"]) {
    const output = await readFile(
      path.join(root, "packages/swarmready/presets", `${name}.json`),
      "utf8",
    );
    const { rules, plugins } = JSON.parse(output) as {
      rules: Record<string, unknown>;
      plugins: string[];
    };
    assert.equal(rules[id], name === "base" ? undefined : "error");
    assert.equal(plugins.includes("promise"), name !== "base");
  }
});

await test("policy data tracks the policy files, the plugin table and the presets", async (t) => {
  const root = await tempDir(t);
  const policy = path.join(root, "packages/swarmready/src/policy/eslint");
  const plugins = path.join(root, "packages/swarmready/src/rule-id.ts");
  const table = 'const builtInPlugins = new Map([\n  ["import-x", "import"],\n]);\n';
  await mkdir(policy, { recursive: true });
  await writeFile(path.join(policy, "max-params.txt"), "repair\n");
  await writeFile(plugins, table);
  assert.match((await syncPolicyData(root, [], false)).join("\n"), /stale.*pnpm presets:generate/u);
  assert.deepEqual(await syncPolicyData(root, [], true), []);
  assert.deepEqual(await syncPolicyData(root, [], false), []);
  const output = path.join(
    root,
    "packages/swarmready-tools/src/config-ratchet/policy-data.generated.ts",
  );
  const generated = await readFile(output, "utf8");
  assert.ok(
    generated.includes(
      'export const defaultProtectedRules: readonly string[] = [\n  "eslint/max-params",\n];',
    ),
  );
  assert.ok(
    generated.includes(
      'export const builtInPlugins: ReadonlyMap<string, string> = new Map<string, string>([\n  ["import-x", "import"],\n]);',
    ),
  );
  await syncPresets(root, [], true);
  for (const name of ["base", "node-cli", "strict"]) {
    const preset = await readFile(
      path.join(root, `packages/swarmready/presets/${name}.json`),
      "utf8",
    );
    assert.ok(
      generated.includes(`  "${name}": \``) || generated.includes(`  [\n    "${name}",\n    \``),
      name,
    );
    const escaped = preset.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
    assert.ok(generated.includes(`\`${escaped}\``), name);
  }

  await writeFile(path.join(policy, "max-depth.txt"), "repair\n");
  assert.equal((await syncPolicyData(root, [], false)).length, 1);
  await syncPolicyData(root, [], true);
  await writeFile(plugins, table.replace('"import"]', '"node"]'));
  assert.equal((await syncPolicyData(root, [], false)).length, 1);
  for (const unreadable of [
    "",
    table.replace('"import"]', "other]"),
    table.replace("  [", "  // ["),
  ]) {
    await writeFile(plugins, unreadable);
    await assert.rejects(syncPolicyData(root, [], false), /cannot read builtInPlugins/u);
  }
});

await test("preserves baseline plugins even with an empty catalog", async (t) => {
  const root = await tempDir(t);
  assert.deepEqual(await syncPresets(root, [], true), []);
  for (const name of ["base", "node-cli", "node-cli.source"]) {
    const output = await readFile(
      path.join(root, "packages/swarmready/presets", `${name}.json`),
      "utf8",
    );
    const { plugins } = JSON.parse(output) as { plugins: string[] };
    for (const plugin of ["eslint", "import", "oxc", "typescript", "unicorn"]) {
      assert.ok(plugins.includes(plugin), `${name} must preserve ${plugin}`);
    }
  }
});

await test("strict requires a promotion criterion and tracking issue", () => {
  const rule = validRule.replace("verdict: adopt", "verdict: strict");
  const errors = validateRule(rule, "rules/typescript/no-console.md").errors;
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? "", /promote-when/u);
  assert.match(errors[1] ?? "", /tracking-issue/u);
  const complete = rule.replace(
    "verdict: strict",
    "verdict: strict\npromote-when: a reproduced defect\ntracking-issue: https://github.com/swarm-ax/swarmready/issues/332",
  );
  assert.deepEqual(validateRule(complete, "rules/typescript/no-console.md").errors, []);
  const placeholder = complete.replace("a reproduced defect", "<measurable criterion>");
  assert.match(
    validateRule(placeholder, "rules/typescript/no-console.md").errors[0] ?? "",
    /promote-when/u,
  );
  const discouraged = complete.replace("verdict: strict", "verdict: discourage");
  const stray = validateRule(discouraged, "rules/typescript/no-console.md").errors;
  assert.equal(stray.length, 2);
  assert.match(stray[0] ?? "", /only applies to strict entries/u);
});

await test("promotion moves a strict rule to base by changing verdict and blocking", async (t) => {
  const root = await tempDir(t);
  const rulePath = path.join(root, "rules/typescript/no-console.md");
  await mkdir(path.dirname(rulePath), { recursive: true });
  const strict = validRule.replace(
    "verdict: adopt",
    "verdict: strict\npromote-when: a reproduced defect\ntracking-issue: https://github.com/swarm-ax/swarmready/issues/332",
  );
  const nonblocking = strict.replace("blocking: true", "blocking: false");
  const verdictOnly = nonblocking.replace("verdict: strict", "verdict: adopt");
  const errors = validateRule(verdictOnly, "rules/typescript/no-console.md").errors;
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /Set blocking: true\./u);
  for (const [rule, expected] of [
    [nonblocking, "strict"],
    [verdictOnly.replace("blocking: false", "blocking: true"), "base"],
  ] as const) {
    await writeFile(rulePath, rule);
    const catalog = await readCatalog(root);
    assert.deepEqual(catalog.errors, []);
    await syncPresets(root, catalog.presets, true);
    for (const preset of ["base", "strict"]) {
      const contents = JSON.parse(
        await readFile(path.join(root, `packages/swarmready/presets/${preset}.json`), "utf8"),
      ) as { rules: Record<string, unknown> };
      assert.equal(
        contents.rules["typescript/no-console"],
        preset === expected ? "error" : undefined,
      );
    }
  }
});
