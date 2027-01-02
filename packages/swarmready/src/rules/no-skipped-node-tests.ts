import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

import { nodeTest, reference, resolve, value } from "./test-determinism/ast.ts";
import { documented } from "./test-determinism/policy.ts";

const quarantine = /^quarantine: #[1-9]\d* \S/u;
const capability = /^capability: \S/u;

function capabilityCheck(sourceCode: SourceCode, node: ESTree.Node, depth = 0): boolean {
  if (depth >= 20) return false;
  const comparison = resolve(sourceCode, node);
  if (comparison.type === "LogicalExpression") {
    if (comparison.operator === "&&")
      return (
        capabilityCheck(sourceCode, comparison.left, depth + 1) ||
        capabilityCheck(sourceCode, comparison.right, depth + 1)
      );
    if (comparison.operator === "||")
      return (
        capabilityCheck(sourceCode, comparison.left, depth + 1) &&
        capabilityCheck(sourceCode, comparison.right, depth + 1)
      );
  }
  if (
    comparison.type !== "BinaryExpression" ||
    (comparison.operator !== "===" && comparison.operator !== "!==")
  )
    return false;
  return (
    capabilityComparison(sourceCode, comparison.left, comparison.right) ||
    capabilityComparison(sourceCode, comparison.right, comparison.left)
  );
}

function environmentKey(sourceCode: SourceCode, node: ESTree.Node): boolean {
  const api = reference(sourceCode, node);
  if (api?.module === "process") return api.path[0] === "env" && api.path.length === 2;
  return (
    api?.module === "" &&
    api.path.length === 3 &&
    api.path[0] === "process" &&
    api.path[1] === "env"
  );
}

function capabilityComparison(
  sourceCode: SourceCode,
  input: ESTree.Node,
  expected: ESTree.Node,
): boolean {
  const subject = resolve(sourceCode, input);
  const setting = value(sourceCode, expected);
  if (subject.type === "CallExpression" && typeof setting === "number") {
    const api = reference(sourceCode, subject.callee);
    return api?.module === "" && api.path.join(".") === "process.getuid";
  }
  if (typeof setting !== "string") return false;
  const api = reference(sourceCode, subject);
  const path = api?.path.join(".");
  return (
    (api?.module === "" && (path === "process.platform" || path === "process.arch")) ||
    (api?.module === "process" && (path === "platform" || path === "arch")) ||
    environmentKey(sourceCode, subject)
  );
}

function isDisabledOptionValue(sourceCode: SourceCode, input: ESTree.Node, depth = 0): boolean {
  if (depth >= 20) return false;
  if (value(sourceCode, input) === false) return true;
  const node = resolve(sourceCode, input);
  if (node.type === "Identifier" && node.name === "undefined") {
    const api = reference(sourceCode, node);
    return api?.module === "" && api.path.length === 1 && api.path[0] === "undefined";
  }
  if (node.type === "UnaryExpression" && node.operator === "void") return true;
  if (node.type === "ConditionalExpression") {
    return (
      isDisabledOptionValue(sourceCode, node.consequent, depth + 1) &&
      isDisabledOptionValue(sourceCode, node.alternate, depth + 1)
    );
  }
  return false;
}

type OptionState = {
  values: ESTree.Node[];
  alwaysDefined: boolean;
};

function optionState(
  sourceCode: SourceCode,
  input: ESTree.Node,
  name: string,
  depth = 0,
): OptionState {
  if (depth >= 20) return { values: [], alwaysDefined: false };
  const node = resolve(sourceCode, input);
  if (node.type === "ObjectExpression") {
    let state: OptionState = { values: [], alwaysDefined: false };
    for (const entry of node.properties) {
      if (entry.type === "SpreadElement") {
        const spread = optionState(sourceCode, entry.argument, name, depth + 1);
        if (spread.alwaysDefined) state = spread;
        else if (spread.values.length > 0)
          state = {
            values: [...state.values, ...spread.values],
            alwaysDefined: state.alwaysDefined,
          };
        continue;
      }
      const keyNode = entry.key;
      const propName =
        !entry.computed && keyNode.type === "Identifier"
          ? keyNode.name
          : keyNode.type === "Literal" && typeof keyNode.value === "string"
            ? keyNode.value
            : undefined;
      if (propName === name) state = { values: [entry.value], alwaysDefined: true };
    }
    return state;
  }
  if (node.type === "ConditionalExpression") {
    const consequent = optionState(sourceCode, node.consequent, name, depth + 1);
    const alternate = optionState(sourceCode, node.alternate, name, depth + 1);
    return {
      values: [...consequent.values, ...alternate.values],
      alwaysDefined: consequent.alwaysDefined && alternate.alwaysDefined,
    };
  }
  if (node.type === "LogicalExpression") {
    if (node.operator === "&&") {
      const right = optionState(sourceCode, node.right, name, depth + 1);
      return { values: right.values, alwaysDefined: false };
    }
    const left = optionState(sourceCode, node.left, name, depth + 1);
    const right = optionState(sourceCode, node.right, name, depth + 1);
    return {
      values: [...left.values, ...right.values],
      alwaysDefined: left.alwaysDefined && right.alwaysDefined,
    };
  }
  return { values: [], alwaysDefined: false };
}

function optionValues(sourceCode: SourceCode, input: ESTree.Node, name: string): ESTree.Node[] {
  return optionState(sourceCode, input, name).values;
}

export default defineRule({
  meta: { type: "problem" },
  create(context) {
    const { sourceCode } = context;

    function documentedEnvironment(contextNode: ESTree.Node, input: ESTree.Node): boolean {
      const predicate = resolve(sourceCode, input);
      return (
        predicate.type === "UnaryExpression" &&
        predicate.operator === "!" &&
        environmentKey(sourceCode, predicate.argument) &&
        documented(context, contextNode, capability)
      );
    }

    function skipGuarded(node: ESTree.CallExpression): boolean {
      let child: ESTree.Node = node;
      for (
        let ancestor: ESTree.Node | null = node.parent;
        ancestor !== null;
        ancestor = ancestor.parent
      ) {
        if (ancestor.type === "IfStatement" && child !== ancestor.test)
          return (
            capabilityCheck(sourceCode, ancestor.test) || documented(context, ancestor, capability)
          );
        if (
          ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
            ancestor.type,
          )
        )
          return false;
        child = ancestor;
      }
      return false;
    }

    return {
      CallExpression(node) {
        const api = reference(sourceCode, node.callee);
        const contextMethod =
          api?.module === "test-context" && api.path.length === 1 ? api.path[0] : undefined;
        const isNodeTest = nodeTest(api);
        const modifier =
          isNodeTest || contextMethod === "skip" || contextMethod === "todo"
            ? api?.path.at(-1)
            : undefined;
        const onlyMethod = isNodeTest && modifier === "only";
        const skipMethod = (isNodeTest || contextMethod === "skip") && modifier === "skip";
        const todoMethod = (isNodeTest || contextMethod === "todo") && modifier === "todo";
        if (!isNodeTest && !skipMethod && !todoMethod) return;

        const activeOptions = (optionName: "only" | "skip" | "todo") =>
          isNodeTest
            ? node.arguments
                .flatMap((arg) => optionValues(sourceCode, arg, optionName))
                .filter((val) => !isDisabledOptionValue(sourceCode, val))
            : [];

        const registration =
          api?.module === "test-context" && (contextMethod === "skip" || contextMethod === "todo")
            ? api.testCall
            : node;
        const title = registration?.arguments[0];
        const name = value(sourceCode, title);
        const testName = typeof name === "string" ? ` ${JSON.stringify(name)}` : "";

        const onlyOptions = activeOptions("only");
        if (onlyMethod || onlyOptions.length > 0) {
          context.report({
            node,
            message: `Focused test${testName} skips the rest of the suite. Remove .only or the only option so the full suite runs.`,
          });
          return;
        }

        const reportIfUnjustified = (
          isMethod: boolean,
          options: ESTree.Node[],
          message: string,
        ): boolean => {
          if (!isMethod && options.length === 0) return false;
          if (documented(context, node, quarantine)) return false;
          if (
            isMethod
              ? skipGuarded(node)
              : options.every(
                  (val) => capabilityCheck(sourceCode, val) || documentedEnvironment(node, val),
                )
          )
            return false;
          context.report({ node, message });
          return true;
        };

        if (
          reportIfUnjustified(
            skipMethod,
            activeOptions("skip"),
            `Skipped test${testName} needs a tracked reason. Restore the test or add // quarantine: #1234 <reason>.`,
          )
        )
          return;

        reportIfUnjustified(
          todoMethod,
          activeOptions("todo"),
          `Todo test${testName} needs a tracked reason. Implement and enable the test or add // quarantine: #1234 <reason>.`,
        );
      },
    };
  },
});
