import { registry } from "./registry.generated.ts";
import {
  emit,
  envelope,
  exitStatus,
  requirePlatform,
  resultEnvelope,
  sanitizeLegacyLine,
  sanitizeLine,
  ToolError,
  toolError,
  ToolResult,
} from "./shared/output.ts";

interface Tool {
  schema: {
    name: string;
    description: string;
    commands: string[];
    flags: string[];
  };
  run(args: string[], json: boolean): unknown;
  // Maps shared runtime codes to the codes this tool promises its callers.
  codes: ReadonlyMap<string, string>;
}

const prefix = "swarmready-";

function isHelpFlag(arg: string): boolean {
  return arg === "--help" || arg === "-h";
}

// A schema flag with a placeholder, such as "--base REF", takes the next argument as its value.
function requestsHelp(name: string, rest: string[], flags: string[] = []): boolean {
  if (name === "help" || rest[0] === "-h") return true;
  let value = false;
  for (const arg of rest) {
    // "--" is never an option value: the tool's parser must reject that invocation.
    if (arg === "--") return false;
    if (value) {
      value = false;
      continue;
    }
    if (arg === "--help") return true;
    value = flags.some((flag) => flag.startsWith(arg + " "));
  }
  return false;
}

function emitHumanToolResult(command: string, data: ToolResult): void {
  if (data.error !== null && data.stderr.length === 0) {
    emit(resultEnvelope(command, data), false, data.rawHumanError);
    if (data.exitCode !== undefined) process.exitCode = data.exitCode;
    return;
  }
  for (const warning of data.warnings)
    console.error(sanitizeLine(warning.code + " " + warning.message));
  for (const entry of data.stderr) console.error(sanitizeLegacyLine(entry));
  if (!data.silent && data.human !== null) {
    for (const entry of data.human.split("\n")) console.log(sanitizeLine(entry));
  }
  if (data.exitCode !== undefined) process.exitCode = data.exitCode;
  else if (data.error !== null) process.exitCode = exitStatus(data.error.code);
}

// The command field names the canonical invocation, never an alias.
function canonical(name: string, rest: string[], listing: boolean, tool?: Tool): string[] {
  if (listing) return [name === "schema" ? "schema" : "help"];
  if (tool === undefined) return [];
  const { name: toolName, commands } = tool.schema;
  if (requestsHelp(name, rest, tool.schema.flags)) return ["help", toolName];
  return [toolName, ...rest.slice(0, 1).filter((arg) => commands.includes(arg))];
}

// argv holds the user arguments. A native binary reached through a
// swarmready-<tool> link passes that basename as invokedAs.
export async function main(argv: string[], invokedAs = ""): Promise<void> {
  const json = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const tools = new Map<string, Tool>();
  for (const tool of registry) tools.set(tool.schema.name, tool);
  const alias = invokedAs.startsWith(prefix) ? invokedAs.slice(prefix.length) : "";
  if (tools.has(alias)) args.unshift(alias);
  const [name = "help", ...rest] = args;
  const listing = name === "schema" || isHelpFlag(name) || (name === "help" && rest.length === 0);
  const target = name === "help" ? rest[0] : name;
  const tool = listing ? undefined : tools.get(target ?? "");
  const help = requestsHelp(name, rest, tool?.schema.flags);
  const command = ["swarmready", ...canonical(name, rest, listing, tool)].join(" ");
  try {
    requirePlatform();
    if (listing) {
      const schema = {
        commands: ["schema", "help <tool>"],
        flags: ["--json", "--help"],
        tools: Array.from(tools.values(), (entry) => entry.schema),
      };
      emit(envelope(command, schema), json);
    } else if (tool === undefined) {
      throw new ToolError(
        "USAGE",
        "Unknown tool " + target + ".",
        "List the tools with swarmready schema.",
      );
    } else {
      const data = help ? tool.schema : await tool.run(rest, json);
      if (data instanceof ToolResult) {
        if (json) emit(resultEnvelope(command, data), true);
        else emitHumanToolResult(command, data);
      } else if (!json && Array.isArray(data)) {
        for (const line of data as unknown[]) emit(envelope(command, line), false);
      } else emit(resultEnvelope(command, data), json);
    }
  } catch (error) {
    emit(envelope(command, null, toolError(error, tool?.codes ?? new Map())), json);
  }
}
