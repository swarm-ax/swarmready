import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseSync, Visitor, type Node } from "oxc-parser";

import { gitFiles, repositoryRoot } from "./git.ts";
import { testOrSmokeSource } from "./test-shards.ts";

const variable = "AGENT_EVIDENCE_ROOT_WITHIN";
const fix =
  "Pass AGENT_EVIDENCE_ROOT_WITHIN set to an existing fixture directory in the child environment.";

function name(node: Node | undefined): string | undefined {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function assignment(node: Node): boolean {
  if (node.type === "BinaryExpression" && node.operator === "+")
    return (
      node.left.type === "Literal" &&
      typeof node.left.value === "string" &&
      node.left.value.startsWith(variable + "=")
    );
  if (node.type === "TemplateLiteral")
    return node.quasis[0]?.value.raw.startsWith(variable + "=") === true;
  return (
    node.type === "Literal" &&
    typeof node.value === "string" &&
    node.value.startsWith(variable + "=") &&
    node.value.length > variable.length + 1
  );
}

function findings(file: string, source: string): string[] {
  const program = parseSync(file, source).program;
  const bindings = new Map<string, Node>();
  const offsets = new Set<number>();

  function contained(node: Node, seen = new Set<string>()): boolean {
    if (source.slice(node.start, node.end) === "process.env") return true;
    if (node.type === "Identifier") {
      const value = bindings.get(node.name);
      if (value === undefined || seen.has(node.name)) return false;
      return contained(value, new Set([...seen, node.name]));
    }
    if (node.type !== "ObjectExpression") return false;
    for (const property of node.properties.toReversed()) {
      if (property.type === "Property" && name(property.key) === variable)
        return (
          !["undefined", ""].includes(name(property.value) ?? "expression") &&
          !(property.value.type === "Literal" && property.value.value === null)
        );
      if (property.type === "SpreadElement" && contained(property.argument, seen)) return true;
    }
    return false;
  }

  new Visitor({
    VariableDeclarator({ id, init }) {
      if (id.type === "Identifier" && init !== null) bindings.set(id.name, init);
    },
    CallExpression({ arguments: args, start }) {
      for (const arg of args) {
        const options = arg.type === "Identifier" ? bindings.get(arg.name) : arg;
        if (options?.type !== "ObjectExpression") continue;
        for (const property of options.properties)
          if (
            property.type === "Property" &&
            name(property.key) === "env" &&
            !contained(property.value)
          )
            offsets.add(property.start);
      }
      const command = name(args[0]);
      const argvArg = args[1];
      const argv = argvArg?.type === "Identifier" ? bindings.get(argvArg.name) : argvArg;
      if (command === undefined || argv?.type !== "ArrayExpression") return;
      const values = argv.elements.filter((entry) => entry !== null);
      if (
        /^(?:.*\/)?env$/u.test(command) &&
        values.some((entry) => ["-", "-i", "--ignore-environment"].includes(name(entry) ?? ""))
      ) {
        // This probe deliberately clears its own environment and uses a simulated home.
        const probe =
          file === "tools/evidence-root-env.test.ts" &&
          source.slice(start, argv.end) === 'runCommand("env", ["-i", ...assignments, ...args]';
        if (!probe && !values.some(assignment)) offsets.add(start);
      }
      if (
        /^(?:.*\/)?(?:sh|bash|zsh)$/u.test(command) &&
        values.some((entry) => name(entry) === "-c")
      ) {
        for (const entry of values) {
          const shell = name(entry);
          if (
            shell !== undefined &&
            /\benv\s+(?:-i\b|--ignore-environment\b)/u.test(shell) &&
            !new RegExp("\\benv\\s+(?:-i|--ignore-environment)\\s+" + variable + "=\\S", "u").test(
              shell,
            )
          )
            offsets.add(entry.start);
        }
      }
    },
  }).visit(program);
  return [...offsets]
    .sort((left, right) => left - right)
    .map((offset) => file + ":" + source.slice(0, offset).split("\n").length + ": " + fix);
}

void test("test and smoke spawns preserve the evidence boundary in fresh environments", () => {
  const root = repositoryRoot();
  const files = gitFiles(root, ["--cached", "--others", "--exclude-standard"]);
  const problems = [...new Set(files)]
    .sort()
    .filter((file) => testOrSmokeSource.test(file) && existsSync(join(root, file)))
    .flatMap((file) => findings(file, readFileSync(join(root, file), "utf8")));
  assert.ok(problems.length === 0, "\n" + problems.join("\n"));
});

void test("the spawn check reports missing boundaries on clean env and replacement options", () => {
  const bad = [
    'runCommand("env", ["-i", "node", "cli.ts"], project);',
    'spawnSync("node", ["cli.ts"], { env: { HOME: project } });',
    'spawnSync("node", ["cli.ts"], { env: {} });',
    'const opts = { env: {} }; spawnSync("node", ["cli.ts"], opts);',
    'const args = ["-i", "node", "cli.ts"]; runCommand("env", args, project);',
    'const clean = {}; execFileSync("node", ["cli.ts"], {env: clean});',
    'runCommand("/bin/sh", ["-c", "env -i node cli.ts"], project);',
  ];
  for (const source of bad) assert.deepEqual(findings("test.ts", source), ["test.ts:1: " + fix]);
  const good = [
    'runCommand("env", ["-i", "AGENT_EVIDENCE_ROOT_WITHIN=" + project, ...args], project);',
    'spawnSync("node", args, { env: { AGENT_EVIDENCE_ROOT_WITHIN: project } });',
    'const env = { ...process.env }; spawnSync("node", args, { env });',
  ];
  for (const source of good) assert.deepEqual(findings("test.ts", source), []);
});
