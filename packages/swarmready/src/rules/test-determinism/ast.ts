import type { Context, ESTree, Variable } from "@oxlint/plugins";

type Node = ESTree.Node;
type Identifier = Extract<Node, { type: "Identifier" }>;
type Property = Extract<ESTree.ObjectExpression["properties"][number], { type: "Property" }>;
type Source = Context["sourceCode"];
export type Api = {
  module: string;
  path: string[];
  testCall?: ESTree.CallExpression;
  promisified?: true;
};

function key(node: Node, computed = false): string | undefined {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

export function member(node: Node | undefined): string | undefined {
  if (node?.type === "MemberExpression") return key(node.property, node.computed);
  return undefined;
}

export function property(node: Node | undefined, name: string): Property | undefined {
  if (node?.type !== "ObjectExpression") return;
  // A later spread or computed key may replace the property.
  for (const entry of node.properties.toReversed()) {
    if (entry.type === "SpreadElement") return;
    const propertyName = key(entry.key, entry.computed);
    if (propertyName === undefined && entry.computed) return;
    if (propertyName === name) return entry;
  }
  return undefined;
}

function unwrap(node: Node): Node {
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "ChainExpression"
  )
    return unwrap(node.expression);
  return node;
}

export function variable(source: Source, node: Identifier): Variable | undefined {
  for (
    let scope: ReturnType<Source["getScope"]> | null = source.getScope(node);
    scope !== null;
    scope = scope.upper
  ) {
    const binding = scope.set.get(node.name);
    if (binding !== undefined) return binding;
  }
  return undefined;
}

function definition(source: Source, node: Identifier) {
  return variable(source, node)?.defs[0];
}

function isGlobal(source: Source, node: Node, name: string): boolean {
  return node.type === "Identifier" && node.name === name && definition(source, node) === undefined;
}

function initializer(source: Source, node: Identifier): Node | undefined {
  const binding = definition(source, node);
  if (binding?.node.type !== "VariableDeclarator" || binding.parent?.type !== "VariableDeclaration")
    return;
  if (binding.parent.kind === "const" && binding.node.id.type === "Identifier")
    return binding.node.init ?? undefined;
  return undefined;
}

export function resolve(source: Source, input: Node, depth = 0): Node {
  const node = unwrap(input);
  if (node.type !== "Identifier" || depth >= 20) return node;
  const init = initializer(source, node);
  return init === undefined ? node : resolve(source, init, depth + 1);
}

export function value(source: Source, input: Node | undefined, depth = 0): unknown {
  if (input === undefined || depth >= 20) return;
  const node = resolve(source, input);
  if (node.type === "Literal") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked;
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const operand = value(source, node.argument, depth + 1);
    if (typeof operand !== "number") return;
    return node.operator === "-" ? -operand : operand;
  }
  if (node.type !== "BinaryExpression") return;
  return binaryValue(source, node, depth);
}

function binaryValue(
  source: Source,
  node: Extract<Node, { type: "BinaryExpression" }>,
  depth: number,
): number | string | undefined {
  const left = value(source, node.left, depth + 1);
  if (typeof left !== "number" && typeof left !== "string") return;
  const right = value(source, node.right, depth + 1);
  if (node.operator === "+" && (typeof left === "string" || typeof right === "string")) {
    if (typeof right === "number" || typeof right === "string") return String(left) + String(right);
    return;
  }
  if (typeof left !== "number" || typeof right !== "number") return;
  if (node.operator === "+") return left + right;
  if (node.operator === "-") return left - right;
  if (node.operator === "*") return left * right;
  if (node.operator === "/") return left / right;
  if (node.operator === "**") return left ** right;
  return undefined;
}

function normalizedModule(module: string): string {
  return module === "node:test" ? module : module.replace(/^node:/u, "");
}

function moduleName(source: Source, node: Node): string | undefined {
  const expression = node.type === "AwaitExpression" ? node.argument : node;
  const argument =
    expression.type === "ImportExpression"
      ? expression.source
      : expression.type === "CallExpression" && isGlobal(source, expression.callee, "require")
        ? expression.arguments[0]
        : undefined;
  const result = value(source, argument);
  if (typeof result === "string") return normalizedModule(result);
  return undefined;
}

function declaredVariable(source: Source, id: Identifier): Variable | undefined {
  for (
    let scope: ReturnType<Source["getScope"]> | null = source.getScope(id);
    scope !== null;
    scope = scope.upper
  ) {
    const binding = scope.set.get(id.name);
    if (binding !== undefined && binding.defs.some((def) => def.name === id)) return binding;
  }
  return undefined;
}

function testCallForCallback(
  source: Source,
  callback: Node,
  depth: number,
): ESTree.CallExpression | undefined {
  const parent = callback.parent;
  if (parent?.type === "CallExpression") return parent;
  const bindingId =
    callback.type === "FunctionDeclaration"
      ? callback.id
      : parent?.type === "VariableDeclarator" &&
          parent.init === callback &&
          parent.id.type === "Identifier" &&
          parent.parent.type === "VariableDeclaration" &&
          parent.parent.kind === "const"
        ? parent.id
        : null;
  if (bindingId === null) return undefined;
  const binding = declaredVariable(source, bindingId);
  if (
    binding === undefined ||
    binding.defs.length !== 1 ||
    binding.references.some((ref) => !ref.init && ref.isWrite())
  )
    return undefined;
  for (const ref of binding.references) {
    if (ref.init) continue;
    const call = ref.identifier.parent;
    if (call.type !== "CallExpression" || !call.arguments.some((arg) => arg === ref.identifier))
      continue;
    const api = reference(source, call.callee, depth + 1);
    if (nodeTest(api) && api.path[0] !== "describe" && api.path[0] !== "suite") return call;
  }
  return undefined;
}

function contextual(source: Source, parameter: Node, depth: number): Api | undefined {
  if (depth >= 20) return;
  const callback = parameter.parent;
  if (
    callback?.type !== "ArrowFunctionExpression" &&
    callback?.type !== "FunctionExpression" &&
    callback?.type !== "FunctionDeclaration"
  )
    return;
  if (callback.params[0] !== parameter) return;
  const call = testCallForCallback(source, callback, depth);
  if (call === undefined) return;
  const callee = unwrap(call.callee);
  if (
    callback.parent === call &&
    call.arguments[0] === callback &&
    callee.type === "MemberExpression" &&
    !call.optional &&
    !callee.optional &&
    member(callee) === "then" &&
    callee.object.type === "ImportExpression"
  ) {
    const module = moduleName(source, callee.object);
    if (module !== undefined) return { module, path: [] };
  }
  const api = reference(source, callee, depth + 1);
  if (nodeTest(api) && api.path[0] !== "describe" && api.path[0] !== "suite")
    return { module: "test-context", path: [], testCall: call };
  return undefined;
}

function importApi(entry: ESTree.ImportDeclaration["specifiers"][number]): Api | undefined {
  if (entry.parent.type !== "ImportDeclaration" || entry.parent.importKind === "type") return;
  if (entry.type === "ImportSpecifier" && entry.importKind === "type") return;
  const name = entry.type === "ImportSpecifier" ? key(entry.imported) : undefined;
  return {
    module: normalizedModule(entry.parent.source.value),
    path: name === undefined ? [] : [name],
  };
}

function bindingApi(source: Source, node: Identifier, depth: number): Api | undefined {
  const binding = definition(source, node);
  if (binding === undefined) return { module: "", path: [node.name] };
  const entry = binding.node;
  if (binding.type === "Parameter") return contextual(source, binding.name, depth);
  if (
    entry.type === "ImportSpecifier" ||
    entry.type === "ImportDefaultSpecifier" ||
    entry.type === "ImportNamespaceSpecifier"
  )
    return importApi(entry);
  if (
    entry.type !== "VariableDeclarator" ||
    entry.parent.type !== "VariableDeclaration" ||
    entry.parent.kind !== "const" ||
    entry.init === null
  )
    return;
  const api = reference(source, entry.init, depth + 1);
  if (api === undefined || entry.id.type === "Identifier") return api;
  if (entry.id.type !== "ObjectPattern") return;
  const field = entry.id.properties.find(
    (part) => part.type === "Property" && part.value === binding.name,
  );
  if (field?.type !== "Property") return;
  const fieldName = key(field.key, field.computed);
  if (fieldName !== undefined) return { ...api, path: [...api.path, fieldName] };
  return undefined;
}

export function reference(source: Source, input: Node, depth = 0): Api | undefined {
  if (depth >= 20) return;
  const node = unwrap(input);
  if (node.type === "Identifier") return bindingApi(source, node, depth);
  if (node.type === "MemberExpression") {
    const name = member(node);
    const api = reference(source, node.object, depth + 1);
    if (api !== undefined && name !== undefined) return { ...api, path: [...api.path, name] };
  }
  const module = moduleName(source, node);
  if (module !== undefined) return { module, path: [] };
  if (node.type === "CallExpression") return promisifiedApi(source, node, depth);
  return undefined;
}

function promisifiedApi(
  source: Source,
  node: ESTree.CallExpression,
  depth: number,
): Api | undefined {
  const callback = node.arguments[0];
  if (callback === undefined) return;
  const wrapper = reference(source, node.callee, depth + 1);
  if (wrapper?.module !== "util" || wrapper.path.join(".") !== "promisify") return;
  const api = reference(source, callback, depth + 1);
  if (api !== undefined) return { ...api, promisified: true };
  return undefined;
}

export function nodeTest(
  api: Api | undefined,
): api is Api & { module: "node:test" | "test-context" } {
  if (api?.module === "test-context") return api.path.length === 1 && api.path[0] === "test";
  if (api?.module !== "node:test") return false;
  const path = api.path[0] === "default" ? api.path.slice(1) : api.path;
  const [name, modifier] = path;
  return (
    (name === undefined ||
      ["test", "it", "describe", "suite", "skip", "only", "todo"].includes(name)) &&
    (modifier === undefined || ["skip", "only", "todo"].includes(modifier)) &&
    path.length <= 2
  );
}

export function contains(source: Source, node: Node, match: (part: Node) => boolean): boolean {
  if (match(node)) return true;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
  return (source.visitorKeys[node.type] ?? []).some((name) => {
    const child = (node as unknown as Record<string, Node | (Node | null)[] | null | undefined>)[
      name
    ];
    if (Array.isArray(child))
      return child.some((part) => part !== null && contains(source, part, match));
    return child !== null && child !== undefined && contains(source, child, match);
  });
}
