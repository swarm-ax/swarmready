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

const controlOrSpace = /^[\p{C}\s]$/u;

function isAsciiSchemeStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiSchemeChar(code: number): boolean {
  return (
    isAsciiSchemeStart(code) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
  );
}

function stepBackControlOrSpace(text: string, index: number): number {
  if (index < 0) return -1;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff && index > 0) {
    const high = text.charCodeAt(index - 1);
    if (high >= 0xd800 && high <= 0xdbff) {
      return controlOrSpace.test(text.slice(index - 1, index + 1)) ? index - 2 : -1;
    }
  }
  return controlOrSpace.test(text.charAt(index)) ? index - 1 : -1;
}

function collapseSchemeSpace(text: string): string {
  const parts: string[] = [];
  let copied = 0;
  let search = 0;
  for (;;) {
    const slashes = text.indexOf("//", search);
    if (slashes < 0) break;
    let cursor = slashes - 1;
    while (cursor >= copied) {
      const next = stepBackControlOrSpace(text, cursor);
      if (next === -1) break;
      cursor = next;
    }
    const gapStart = cursor + 1;
    if (gapStart < slashes && cursor >= copied && text.charCodeAt(cursor) === 58) {
      let schemeStart = cursor;
      let hasLetter = false;
      while (schemeStart > copied) {
        const code = text.charCodeAt(schemeStart - 1);
        if (!isAsciiSchemeChar(code)) break;
        if (isAsciiSchemeStart(code)) hasLetter = true;
        schemeStart -= 1;
      }
      if (hasLetter) {
        parts.push(text.slice(copied, gapStart));
        copied = slashes;
      }
    }
    search = slashes + 2;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

function isTokenDelimiter(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 34 ||
    code === 39 ||
    code === 96 ||
    code === 124
  );
}

function isUserinfoChar(code: number): boolean {
  // RFC 3986 Section 3.2.1: unreserved / pct-encoded / sub-delims / ":" plus non-ASCII
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 46 ||
    code === 95 ||
    code === 126 ||
    code === 37 ||
    code === 33 ||
    code === 36 ||
    code === 38 ||
    code === 39 ||
    code === 40 ||
    code === 41 ||
    code === 42 ||
    code === 43 ||
    code === 44 ||
    code === 59 ||
    code === 61 ||
    code === 58 ||
    code >= 128
  );
}

function hasSchemelessCredential(token: string): boolean {
  // Disjoint backward scans over [floor, at) keep total work O(n).
  let pos = 0;
  let floor = 0;
  while (pos < token.length) {
    const at = token.indexOf("@", pos);
    if (at === -1) return false;
    let start = at;
    let firstColon = -1;
    while (start > floor) {
      const code = token.charCodeAt(start - 1);
      if (!isUserinfoChar(code)) break;
      if (code === 58) firstColon = start - 1;
      start -= 1;
    }
    if (firstColon > start) return true;
    floor = at + 1;
    pos = at + 1;
  }
  return false;
}

function redactSchemelessCredentials(text: string): string {
  if (!text.includes("@") || !text.includes(":")) return text;
  let out = "";
  let copied = 0;
  let start = 0;
  const len = text.length;
  while (start < len) {
    while (start < len && isTokenDelimiter(text.charCodeAt(start))) start += 1;
    if (start >= len) break;
    let end = start;
    while (end < len && !isTokenDelimiter(text.charCodeAt(end))) end += 1;
    if (hasSchemelessCredential(text.slice(start, end))) {
      out += text.slice(copied, start) + "<redacted>";
      copied = end;
    }
    start = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function redactSegment(segment: string): string {
  const first = sanitizeLegacyLine(segment);
  const normalized = collapseSchemeSpace(first);
  const sanitized = normalized === first ? first : sanitizeLegacyLine(normalized);
  return redactSchemelessCredentials(sanitized);
}

function field(record: unknown, key: string): unknown {
  if (record === null || typeof record !== "object") return undefined;
  return (record as Record<string, unknown>)[key];
}

function invalidPayload(): ToolResult {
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

export function run(): Promise<unknown> {
  let input: string;
  try {
    input = readFileSync(0, "utf8");
  } catch {
    return Promise.resolve(invalidPayload());
  }
  return Promise.resolve(
    evaluateAgentGuard(input, process.env.SWARMREADY_GITHUB_POLL === "user-requested"),
  );
}

export function evaluateAgentGuard(input: string, pollAllowed: boolean): ToolResult {
  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    return invalidPayload();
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

  const { verdict, segment } = guardDetail(command, pollAllowed);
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
