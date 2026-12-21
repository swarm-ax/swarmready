import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { posix } from "node:path";

import { parseSync, Visitor, type Node } from "oxc-parser";

export const modulePath = /\.(?:ts|mts|js|mjs)$/u;

type ModuleGraphOptions = {
  aliases?: (importer: string) => ReadonlyMap<string, readonly string[]>;
  external?: (specifier: string, importer: string) => boolean;
  implicit?: (file: string) => readonly string[];
  scanReferences?: (file: string) => boolean;
  bounded?: ReadonlyMap<string, string>;
};

export type ModuleGraph = {
  importers: ReadonlyMap<string, ReadonlySet<string>>;
  opaque: ReadonlySet<string>;
  opaqueProcessTests: ReadonlySet<string>;
  unbounded: boolean;
};

function candidates(file: string): string[] {
  if (file.endsWith(".js")) return [file, file.replace(/\.js$/u, ".ts")];
  if (file.endsWith(".mjs")) return [file, file.replace(/\.mjs$/u, ".mts")];
  if (posix.extname(file) !== "") return [file];
  return [
    file,
    ...[".ts", ".mts", ".js", ".mjs"].flatMap((ext) => [file + ext, file + "/index" + ext]),
  ];
}

function aliasTargets(
  specifier: string,
  aliases: ReadonlyMap<string, readonly string[]> | undefined,
): string[] {
  const exact = aliases?.get(specifier);
  if (exact !== undefined) return [...exact];
  const targets: string[] = [];
  for (const [key, values] of aliases ?? []) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      specifier.length >= prefix.length + suffix.length
    ) {
      const match = specifier.slice(star, specifier.length - suffix.length);
      targets.push(...values.map((value) => value.replace("*", () => match)));
    }
  }
  return targets;
}

function unwrapExpression(expression: Node | null | undefined): Node | null | undefined {
  let node = expression;
  while (
    node?.type === "TSAsExpression" ||
    node?.type === "TSSatisfiesExpression" ||
    node?.type === "TSTypeAssertion" ||
    node?.type === "TSNonNullExpression"
  )
    node = node.expression;
  return node;
}

function moduleInputs(file: string, source: string, scanReferences: boolean) {
  const specifiers = new Set<string>();
  const references = new Set<string>();
  const parsed = parseSync(file, source);
  let opaque = parsed.errors.length > 0;
  const scriptExtension = /^\.(?:[m]?[jt]s|sh|py)$/u;
  const extensionBindings = new Set<string>();
  const computedSuffixes = new Set<string>();
  function reference(value: string) {
    if (!scanReferences) return;
    // Includes paths passed to child processes, URLs and inline fixture scripts.
    for (const [match] of value.matchAll(
      /(?:[\w@.-]+\/)*[\w.-]+\.(?:[m]?[jt]s|sh|py|md|svg|png|jpg|webp)(?![\w.-])/gu,
    )) {
      // Bare documentation names commonly refer to files created inside scratch repositories.
      if (!modulePath.test(match) && !/\.(?:sh|py)$/u.test(match) && !match.includes("/")) continue;
      references.add(match);
    }
  }

  new Visitor({
    ImportDeclaration(node) {
      specifiers.add(node.source.value);
      if (
        ["module", "node:module"].includes(node.source.value) &&
        node.specifiers.some((specifier) => specifier.type !== "ImportSpecifier")
      )
        opaque = true;
    },
    ExportAllDeclaration(node) {
      specifiers.add(node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source !== null) specifiers.add(node.source.value);
    },
    TSImportType(node) {
      specifiers.add(node.source.value);
    },
    ImportExpression(node) {
      const value = node.source;
      if (value.type === "Literal" && typeof value.value === "string") specifiers.add(value.value);
      else if (value.type === "TemplateLiteral" && value.expressions.length === 0) {
        const cooked = value.quasis[0]?.value.cooked;
        if (typeof cooked === "string") specifiers.add(cooked);
        else opaque = true;
      } else opaque = true;
    },
    TSImportEqualsDeclaration() {
      opaque = true;
    },
    Identifier({ name }) {
      if (["createRequire", "require", "getBuiltinModule", "registerHooks", "eval"].includes(name))
        opaque = true;
    },
    MemberExpression({ object, property }) {
      const name =
        property.type === "Identifier"
          ? property.name
          : property.type === "Literal"
            ? property.value
            : undefined;
      if (
        (object.type === "MetaProperty" && name === "resolve") ||
        name === "createRequire" ||
        name === "getBuiltinModule" ||
        name === "registerHooks"
      )
        opaque = true;
    },
    Literal({ value }) {
      if (typeof value === "string") reference(value);
    },
    VariableDeclarator({ id, init }) {
      const value = unwrapExpression(init);
      if (
        id.type === "Identifier" &&
        value?.type === "Literal" &&
        typeof value.value === "string" &&
        scriptExtension.test(value.value)
      )
        extensionBindings.add(id.name);
    },
    // A computed script path can hide a subprocess dependency in otherwise static code.
    TemplateLiteral({ quasis, expressions }) {
      const suffix = quasis.at(-1)?.value.raw ?? "";
      const lastExpression = unwrapExpression(expressions.at(-1));
      if (suffix === "" && lastExpression?.type === "Identifier")
        computedSuffixes.add(lastExpression.name);
      if (
        expressions.length > 0 &&
        scriptExtension.test(suffix) &&
        quasis.every(({ value }) => /^[-\w./@]*$/u.test(value.raw))
      )
        opaque = true;
    },
    BinaryExpression({ operator, right }) {
      if (operator !== "+") return;
      const value = unwrapExpression(right);
      if (value?.type === "Identifier") computedSuffixes.add(value.name);
      if (
        value?.type === "Literal" &&
        typeof value.value === "string" &&
        scriptExtension.test(value.value)
      )
        opaque = true;
    },
    NewExpression({ callee, arguments: args }) {
      const destination = unwrapExpression(args[0]);
      const base = unwrapExpression(args[1]);
      if (
        callee.type === "Identifier" &&
        callee.name === "URL" &&
        destination?.type === "BinaryExpression" &&
        destination.operator === "+" &&
        base?.type === "MemberExpression" &&
        base.object.type === "MetaProperty"
      )
        opaque = true;
    },
    TemplateElement({ value }) {
      reference(value.raw);
    },
  }).visit(parsed.program);
  opaque ||= [...computedSuffixes].some((name) => extensionBindings.has(name));
  return { specifiers, references, opaque };
}

export function buildModuleGraph(
  sources: ReadonlyMap<string, string>,
  options: ModuleGraphOptions = {},
): ModuleGraph {
  const importers = new Map<string, Set<string>>();
  const opaque = new Set<string>();
  const opaqueProcessTests = new Set<string>();
  const byName = new Map<string, string[]>();
  let unbounded = false;

  for (const file of sources.keys()) {
    const parts = file.split("/");
    for (let index = 0; index < parts.length; index++) {
      const suffix = parts.slice(index).join("/");
      const entries = byName.get(suffix) ?? [];
      entries.push(file);
      byName.set(suffix, entries);
    }
  }
  for (const [file, source] of sources) {
    if (!modulePath.test(file)) continue;
    // A process test can launch a script through arbitrary code in a helper or a child.
    if (file.endsWith(".process.test.ts")) opaqueProcessTests.add(file);
    const inputs = moduleInputs(file, source, options.scanReferences?.(file) ?? true);
    const dependencies = new Set(options.implicit?.(file));
    const aliases = options.aliases?.(file);
    for (const specifier of inputs.specifiers) {
      if (isBuiltin(specifier)) continue;
      const relative = specifier.startsWith("./") || specifier.startsWith("../");
      const targets = relative
        ? [posix.join(posix.dirname(file), specifier)]
        : aliasTargets(specifier, aliases);
      const matches = targets.flatMap(candidates).filter((target) => sources.has(target));
      for (const match of matches) dependencies.add(match);
      if (
        matches.length === 0 &&
        (relative || targets.length > 0 || options.external?.(specifier, file) !== true)
      )
        inputs.opaque = true;
      // Import specifiers already have precise edges. Keep script references separate.
      inputs.references.delete(specifier);
    }
    for (const reference of inputs.references) {
      const paths = new Set([
        ...candidates(posix.normalize(reference)),
        ...candidates(posix.join(posix.dirname(file), reference)),
      ]);
      for (const name of candidates(reference))
        for (const match of byName.get(name) ?? []) paths.add(match);
      for (const match of paths) if (sources.has(match)) dependencies.add(match);
    }
    for (const target of dependencies) {
      const reverse = importers.get(target) ?? new Set<string>();
      reverse.add(file);
      importers.set(target, reverse);
    }
    if (inputs.opaque) {
      opaque.add(file);
      if (options.bounded?.get(file) !== createHash("sha256").update(source).digest("hex"))
        unbounded = true;
    }
  }
  return { importers, opaque, opaqueProcessTests, unbounded };
}
