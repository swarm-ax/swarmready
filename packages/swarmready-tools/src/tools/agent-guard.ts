import { readFileSync } from "node:fs";

import { guardDetail } from "../agent-guard/command.ts";
import { sanitizeLegacyLine, ToolError, ToolResult } from "../shared/output.ts";

export const schema = {
  name: "agent-guard",
  description:
    "Check a PreToolUse Bash JSON payload on stdin for unsafe process or GitHub polling commands.",
  commands: [] as string[],
  flags: ["--help", "--json"],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

const messages = {
  process:
    "Shared host: stop only a process you started with kill <recorded-pid> or kill -- -<owned-pgid>.",
  poll: "Shared GitHub quota: run gh pr checks <pr> once, use your harness's PR status notifications, or run timeout <seconds> gh run watch <id> --exit-status.",
};

const schemeColonSpace = /([a-zA-Z][a-zA-Z0-9+.-]*:)[\p{C}\s]+(\/\/)/gu;
const schemelessCredential = /[^\s"'`();|&/=:]+:[^\s"'`/?#;|]+@[^\s"'`/;|)]+/gu;

function redactSegment(segment: string): string {
  const normalized = sanitizeLegacyLine(segment).replace(schemeColonSpace, "$1$2");
  return sanitizeLegacyLine(normalized).replace(schemelessCredential, "<redacted>");
}

function field(record: unknown, key: string): unknown {
  if (record === null || typeof record !== "object") return undefined;
  return (record as Record<string, unknown>)[key];
}

export function run(): Promise<unknown> {
  return Promise.resolve(runAgentGuard());
}

function runAgentGuard(): ToolResult {
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return new ToolResult(
      null,
      null,
      new ToolError(
        "AGENT_GUARD_USAGE",
        "Agent command guard: pass the PreToolUse JSON payload on stdin.",
        "Pass the PreToolUse JSON payload on stdin.",
      ),
      [],
      { exitCode: 2, rawHumanError: true },
    );
  }

  if (field(payload, "hook_event_name") !== "PreToolUse") {
    return new ToolResult({ verdict: "allow", segment: "" }, null);
  }
  if (field(payload, "tool_name") !== "Bash") {
    return new ToolResult({ verdict: "allow", segment: "" }, null);
  }
  const command = field(field(payload, "tool_input"), "command");
  if (typeof command !== "string") {
    return new ToolResult(
      null,
      null,
      new ToolError(
        "AGENT_GUARD_USAGE",
        "Agent command guard: configure Bash PreToolUse to pass tool_input.command.",
        "Configure Bash PreToolUse to pass tool_input.command.",
      ),
      [],
      { exitCode: 2, rawHumanError: true },
    );
  }

  const { verdict, segment } = guardDetail(
    command,
    process.env.SWARMREADY_GITHUB_POLL === "user-requested",
  );
  if (verdict !== "allow") {
    const clean = redactSegment(segment)
      .replaceAll(/[\p{C}\s]+/gu, " ")
      .trim();
    const chars = Array.from(clean);
    const short = chars.length > 80 ? chars.slice(0, 79).join("") + "…" : clean;
    const message = `Blocked ${JSON.stringify(short)}. ${messages[verdict]}`;
    return new ToolResult(
      { verdict, segment: short },
      null,
      new ToolError("AGENT_GUARD_BLOCKED", message, messages[verdict]),
      [],
      { exitCode: 2, rawHumanError: true },
    );
  }
  return new ToolResult({ verdict: "allow", segment: "" }, null);
}
