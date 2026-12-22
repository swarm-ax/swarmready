import { stripVTControlCharacters } from "node:util";

import { hasUserinfo } from "./evidence-set.ts";

export class ToolError extends Error {
  readonly code: string;
  readonly nextAction: string;
  constructor(code: string, message: string, nextAction: string) {
    super(message);
    this.code = code;
    this.nextAction = nextAction;
  }
}

// Quote a value for a POSIX shell command in a nextAction.
export function shellQuote(value: string): string {
  return /^[\w./@%+=:,-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function requirePlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "linux" && platform !== "darwin")
    throw new ToolError(
      "UNSUPPORTED_PLATFORM",
      "swarmready requires Linux or macOS.",
      "Run swarmready on Linux or macOS.",
    );
}

export interface Warning {
  code: string;
  message: string;
}
export interface ToolResultOptions {
  silent?: boolean | undefined;
  stderr?: readonly string[] | undefined;
  exitCode?: 0 | 1 | 2 | undefined;
  rawHumanError?: boolean | undefined;
}

export class ToolResult {
  data: unknown;
  human: string | null;
  error: ToolError | null;
  warnings: Warning[];
  silent: boolean;
  stderr: readonly string[];
  exitCode: 0 | 1 | 2 | undefined;
  rawHumanError: boolean;
  constructor(
    data: unknown,
    human: string | null = null,
    error: ToolError | null = null,
    warnings: Warning[] = [],
    options?: ToolResultOptions,
  ) {
    this.data = data;
    this.human = human;
    this.error = error;
    this.warnings = warnings;
    this.silent = options?.silent ?? false;
    this.stderr = options?.stderr ?? [];
    this.exitCode = options?.exitCode;
    this.rawHumanError = options?.rawHumanError ?? false;
  }
}

interface Envelope {
  schema: 1;
  ok: boolean;
  command: string;
  data: unknown;
  warnings: Warning[];
  error: { code: string; message: string; nextAction: string } | null;
}
export function envelope(
  command: string,
  data: unknown,
  error: ToolError | null = null,
  warnings: Warning[] = [],
): Envelope {
  return {
    schema: 1 as const,
    ok: error === null,
    command,
    data: data === undefined ? null : data,
    warnings: warnings.map(({ code, message }) => ({ code, message })),
    error:
      error === null
        ? null
        : { code: error.code, message: error.message, nextAction: error.nextAction },
  };
}

export function resultEnvelope(command: string, data: unknown): Envelope {
  return data instanceof ToolResult
    ? envelope(command, data.data, data.error, data.warnings)
    : envelope(command, data);
}

// Report any failure as an actionable error in the tool's own code set.
export function toolError(error: unknown, codes: ReadonlyMap<string, string>): ToolError {
  const failure =
    error instanceof ToolError
      ? error
      : new ToolError(
          "COMMAND_FAILED",
          error instanceof Error ? error.message : String(error),
          "Report this message at https://github.com/swarm-ax/swarmready/issues/new",
        );
  const code = codes.get(failure.code);
  return code === undefined ? failure : new ToolError(code, failure.message, failure.nextAction);
}

// Usage and configuration errors exit 2, so a caller can tell a wrong
// invocation from a failed operation. Every other failure exits 1.
export function exitStatus(code: string): 1 | 2 {
  return /(?:^|_)(?:USAGE|CONFIG)$/u.test(code) ? 2 : 1;
}

const urlWithUserinfo = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*@[^\s]*/giu;

export function sanitizeLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\r\n]+/gu, " ");
}

export function sanitizeLegacyLine(text: string): string {
  const withoutControls = stripVTControlCharacters(text).replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
  const redacted = hasUserinfo(withoutControls)
    ? withoutControls.replace(urlWithUserinfo, "<redacted-url>")
    : withoutControls;
  return hasUserinfo(redacted) ? "<redacted>" : redacted;
}

// JSON leaves DEL, C1 controls, U+2028 and U+2029 raw. Their escapes parse to the same value.
function printableJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\p{Cc}\u2028\u2029]/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function emit(result: Envelope, json: boolean, rawHumanError = false): void {
  const { error, data } = result;
  if (json) console.log(printableJson(result));
  else {
    for (const warning of result.warnings)
      console.error(sanitizeLine(warning.code + " " + warning.message));
    if (error !== null)
      console.error(
        rawHumanError
          ? sanitizeLegacyLine(error.message)
          : sanitizeLine([error.code, error.message, error.nextAction].join(" ")),
      );
    else console.log(sanitizeLine(typeof data === "string" ? data : JSON.stringify(data)));
  }
  if (error !== null) process.exitCode = exitStatus(error.code);
}
