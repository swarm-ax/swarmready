import { globSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { parseSync, Visitor, type Node } from "oxc-parser";

import { parseOptions, singleLine } from "./diagnostic.ts";
import { readMarkdown } from "./docs/markdown.ts";
import { worktreeCaseCatalogPath } from "./docs/worktree-cases.ts";

const root = path.dirname(import.meta.dirname);
const defaultTestsDir = "packages/swarmready-tools/src/worktree";
const usage = "node tools/worktree-case-coverage.ts [--catalog <file>] [--tests-dir <dir>]";
const id = /(?<![\w\0-])WL-[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\w\0]|-[\w\0])/gu;

function catalogIds(source: string): Set<string> {
  // Level-three WL- headings define cases; tables and other prose only reference them.
  const ids = new Set<string>();
  const lines = source.split(/\r?\n/u);
  for (const { value, line } of readMarkdown(source).prose) {
    if (value !== lines[line - 1]) continue;
    const heading = /^ {0,3}### (WL-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=[ \t]|$)/u.exec(value);
    if (heading?.[1] !== undefined) ids.add(heading[1]);
  }
  return ids;
}

function nameText(expression: Node | undefined, constants: ReadonlyMap<string, string>): string {
  if (expression?.type === "Literal" && typeof expression.value === "string")
    return expression.value;
  if (expression?.type === "Identifier") return constants.get(expression.name) ?? "\0";
  if (expression?.type === "BinaryExpression" && expression.operator === "+")
    return nameText(expression.left, constants) + nameText(expression.right, constants);
  if (expression?.type === "TemplateLiteral")
    return expression.quasis
      .map(({ value }, index) => {
        const next = expression.expressions[index];
        return (value.cooked ?? value.raw) + (next === undefined ? "" : nameText(next, constants));
      })
      .join("");
  return "\0";
}

function disabledTest(options: Node | undefined): boolean {
  return (
    options?.type === "ObjectExpression" &&
    options.properties.some((property) => {
      if (property.type !== "Property") return false;
      const { key, value, computed } = property;
      const name =
        key.type === "Identifier" && !computed
          ? key.name
          : key.type === "Literal"
            ? key.value
            : undefined;
      return (
        (name === "skip" || name === "todo") && !(value.type === "Literal" && value.value === false)
      );
    })
  );
}

function testNames(file: string, source: string) {
  const { program, errors } = parseSync(file, source);
  if (errors[0] !== undefined) throw new Error(`${file}: ${errors[0].message}`);
  const constants = new Map<string, string>();
  for (const declaration of program.body) {
    if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const { id, init } of declaration.declarations) {
      if (id.type === "Identifier" && init !== null)
        constants.set(id.name, nameText(init, constants));
    }
  }
  const names: { name: string; line: number }[] = [];
  const contexts: { name: string; start: number; end: number }[] = [];
  new Visitor({
    CallExpression({ callee, arguments: args, start }) {
      const isTest =
        callee.type === "Identifier" && (callee.name === "test" || callee.name === "it");
      const receiver =
        callee.type === "MemberExpression" && callee.object.type === "Identifier"
          ? callee.object.name
          : undefined;
      const isSubtest =
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        callee.property.name === "test" &&
        contexts.some(
          ({ name, start: from, end }) => name === receiver && start > from && start < end,
        );
      if (!isTest && !isSubtest) return;
      const first = args[0];
      const callback = args.at(-1);
      if (
        first === undefined ||
        first === callback ||
        (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression") ||
        disabledTest(args[1])
      )
        return;
      const namesAtCall =
        first.type === "ConditionalExpression" ? [first.consequent, first.alternate] : [first];
      const line = source.slice(0, first.start).split("\n").length;
      for (const expression of namesAtCall)
        names.push({ name: nameText(expression, constants), line });
      const param = callback.params[0];
      if (param?.type === "Identifier")
        contexts.push({ name: param.name, start: callback.start, end: callback.end });
    },
  }).visit(program);
  return names;
}

function main() {
  const { values } = parseOptions(
    { options: { catalog: { type: "string" }, "tests-dir": { type: "string" } } },
    usage,
  );
  const catalog = values.catalog ?? path.join(root, worktreeCaseCatalogPath);
  const testsDir = path.resolve(values["tests-dir"] ?? path.join(root, defaultTestsDir));
  const ids = catalogIds(readFileSync(catalog, "utf8"));
  if (!statSync(testsDir).isDirectory()) throw new Error(`Expected a tests directory: ${testsDir}`);
  const covered = new Set<string>();
  const unknown = new Set<string>();
  for (const entry of globSync("**/*.test.ts", { cwd: testsDir }).sort()) {
    const file = path.join(testsDir, entry);
    const display = path.relative(process.cwd(), file);
    for (const { name, line } of testNames(file, readFileSync(file, "utf8"))) {
      for (const [caseId] of name.matchAll(id)) {
        if (ids.has(caseId)) covered.add(caseId);
        else unknown.add(`unknown ${caseId} ${singleLine(display)}:${line}`);
      }
    }
  }
  const missing = [...ids].filter((caseId) => !covered.has(caseId));
  for (const caseId of missing) console.error(`missing ${caseId}`);
  for (const diagnostic of unknown) console.error(diagnostic);
  if (missing.length > 0 || unknown.size > 0) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(singleLine(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
