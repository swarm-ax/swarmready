import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  checkDesignMarkdown,
  renderCriteriaMarkdown,
  renderScaffold,
} from "../design-criteria/check.ts";
import { findDesignCriteriaRoot, loadDesignCriteria } from "../design-criteria/config.ts";
import { changedDesigns, readStaged } from "../design-criteria/git-diff.ts";
import {
  checkerConfig,
  checkHook,
  findings,
  hookPath,
  readDesign,
  readInput,
  usage,
} from "../design-criteria/hook.ts";
import { atomicWrite, recordBytes } from "../shared/files.ts";
import { exitStatus, ToolError, ToolResult } from "../shared/output.ts";

export const schema = {
  name: "design-criteria",
  description:
    "Show criteria, scaffold a matrix, check designs or Git changes, validate edits, or initialize config.",
  commands: ["show", "check", "scaffold", "hook", "init"],
  flags: [
    "--id ID",
    "--repo-dir DIR",
    "--config FILE",
    "--no-user-config",
    "--no-repo-config",
    "--builtin-only",
    "--stdin",
    "--filename NAME",
    "--changed-from REF",
    "--staged",
    "--fail-on-gap",
    "--full",
    "--missing FILE",
    "--advisory",
    "--json",
  ],
};

export const codes: ReadonlyMap<string, string> = new Map([
  ["DESIGN_CRITERIA_USAGE", "DESIGN_CRITERIA_USAGE"],
  ["DESIGN_CRITERIA_CONFIG", "DESIGN_CRITERIA_CONFIG"],
  ["DESIGN_CRITERIA_INCOMPLETE", "DESIGN_CRITERIA_INCOMPLETE"],
]);

const common = ["repo-dir", "config", "no-user-config", "no-repo-config"];
const commandFlags = {
  show: ["id", "builtin-only"],
  check: ["stdin", "filename", "changed-from", "staged", "fail-on-gap", "full", "builtin-only"],
  scaffold: ["missing", "builtin-only"],
  hook: ["advisory"],
  init: [],
};

function parse(command: keyof typeof commandFlags, args: string[]) {
  const parsed = parseArgs({
    args,
    allowPositionals: command === "check",
    tokens: true,
    options: {
      id: { type: "string" },
      "repo-dir": { type: "string" },
      config: { type: "string" },
      "no-user-config": { type: "boolean" },
      "no-repo-config": { type: "boolean" },
      "builtin-only": { type: "boolean" },
      stdin: { type: "boolean" },
      filename: { type: "string" },
      "changed-from": { type: "string" },
      staged: { type: "boolean" },
      "fail-on-gap": { type: "boolean" },
      full: { type: "boolean" },
      missing: { type: "string" },
      advisory: { type: "boolean" },
    },
  });
  const flags = command === "init" ? [] : [...common, ...commandFlags[command]];
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    const { name, value } = token;
    if (seen.has(name)) throw usage("Pass --" + name + " only once.");
    if (value === "" || !flags.includes(name))
      throw usage("Invalid --" + name + " for " + command + ".");
    seen.add(name);
  }
  return parsed;
}

function init(): ToolResult {
  const dir = join(findDesignCriteriaRoot(process.cwd()) ?? process.cwd(), ".swarmready");
  const path = join(dir, "design-criteria.json");
  try {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (entry !== undefined && !entry.isDirectory()) throw new Error("Expected a real directory.");
    const target = lstatSync(path, { throwIfNoEntry: false });
    if (target !== undefined && !target.isFile())
      throw new Error("Expected a regular file at " + path + ".");
    const created = atomicWrite(path, '{\n  "schemaVersion": 1\n}\n', "create");
    if (!created && !lstatSync(path).isFile())
      throw new Error("Expected a regular file at " + path + ".");
    return new ToolResult({ path, created }, (created ? "Created " : "Already exists: ") + path);
  } catch (error) {
    throw new ToolError(
      "DESIGN_CRITERIA_CONFIG",
      error instanceof Error ? error.message : String(error),
      "Use a writable .swarmready directory and a regular design-criteria.json file, then rerun swarmready design-criteria init.",
    );
  }
}

function execute(args: string[]): ToolResult {
  const [command, ...rest] = args;
  if (command === undefined || !schema.commands.includes(command))
    throw usage("Choose show, check, scaffold, hook, or init.");
  const { values, positionals } = parse(command as keyof typeof commandFlags, rest);
  if (command === "init") return init();

  const { filename, "changed-from": ref } = values;
  const stdin = values.stdin === true;
  const staged = values.staged === true;
  if (command === "check") {
    const sources =
      Number(positionals.length > 0) + Number(stdin) + Number(staged) + Number(ref !== undefined);
    if (sources !== 1 || (filename !== undefined && !stdin))
      throw usage("Choose FILE ..., --stdin [--filename NAME], --changed-from REF, or --staged.");
  }
  const file = command === "hook" ? hookPath() : undefined;
  if (command === "hook" && file === undefined) return findings([]);
  const cwd = resolve(values["repo-dir"] ?? process.cwd());
  const config = loadDesignCriteria({
    repoDir: cwd,
    ...(values.config === undefined ? {} : { config: values.config }),
    noUserConfig: values["no-user-config"] === true,
    noRepoConfig: values["no-repo-config"] === true,
    builtinOnly: values["builtin-only"] === true,
  });
  if (file !== undefined) {
    const root = config.repoRoot ?? findDesignCriteriaRoot(cwd) ?? cwd;
    return checkHook(file, cwd, root, config, values.advisory === true);
  }
  if (command === "show") {
    const criteria = config.criteria.filter(
      ({ id }) => values.id === undefined || values.id === id,
    );
    if (criteria.length === 0)
      throw usage(
        "Unknown criterion " + values.id + ".",
        "Run swarmready design-criteria show to list active IDs.",
      );
    return new ToolResult({ criteria }, renderCriteriaMarkdown(criteria).trimEnd());
  }
  const checking = checkerConfig(config);
  if (command === "scaffold") {
    const markdown = renderScaffold(
      checking,
      values.missing === undefined ? undefined : readDesign(values.missing),
    );
    return new ToolResult({ markdown }, markdown.trimEnd() || null);
  }
  const check = (text: string, name: string) =>
    checkDesignMarkdown(text, checking, { file: name, failOnGap: values["fail-on-gap"] === true });
  const limit = values.full === true ? Infinity : 10;
  if (stdin) return findings([check(readInput(), filename ?? "<stdin>")], limit);
  const diff =
    staged || ref !== undefined ? changedDesigns(cwd, config.designPaths, ref) : undefined;
  const files = (diff?.files ?? positionals).map((path) => {
    const text =
      staged && diff !== undefined
        ? readStaged(diff.root, path, recordBytes)
        : readDesign(diff === undefined ? path : join(diff.root, path));
    return check(text, path);
  });
  return findings(files, limit);
}

export function runDesignCriteriaCli(args: string[]): ToolResult {
  try {
    const result = execute(args);
    result.exitCode ??= 0;
    return result;
  } catch (error) {
    const failure =
      error instanceof ToolError
        ? error
        : usage(error instanceof Error ? error.message : String(error));
    const action = "action: " + failure.nextAction.replace(/^action: /u, "");
    return new ToolResult(null, null, failure, [], {
      stderr: [failure.code + " " + failure.message, action],
      exitCode: exitStatus(failure.code),
    });
  }
}

export function run(args: string[], json: boolean): ToolResult {
  const result = runDesignCriteriaCli(args);
  // Apply the hook's event-specific status after emitting the JSON envelope.
  if (json && args[0] === "hook" && result.error !== null) {
    const status = result.exitCode;
    setImmediate(() => {
      process.exitCode = status;
    });
  }
  return result;
}
