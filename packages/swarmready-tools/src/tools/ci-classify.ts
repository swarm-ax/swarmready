import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { classifyFailure, parseSignatures } from "../ci-recovery/classifier.ts";
import type { FailureSignature } from "../ci-recovery/classifier.ts";
import { sanitizeLegacyLine, ToolError, ToolResult } from "../shared/output.ts";

export const schema = {
  name: "ci-classify",
  description:
    "Classify failed GitHub Actions job logs (JOB.log ...) as infrastructure, environment, intermittent-test or functional-defect.",
  commands: [] as string[],
  flags: ["--complete", "--signatures FILE.json", "--help", "--json"],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

const usage = "Usage: swarmready-ci-classify [--complete] [--signatures FILE.json] JOB.log ...";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(code: string, detail: string): ToolResult {
  // Sanitize the detail alone, so a redaction keeps the usage line and --json never echoes
  // URL userinfo or terminal controls.
  const collapsed = sanitizeLegacyLine(detail).replaceAll(/\s+/gu, " ").trim();
  const text = /[.!?]$/u.test(collapsed) ? collapsed : collapsed + ".";
  // Legacy callers read one stderr line and exit 1; --json keeps the standard exit status.
  return new ToolResult(null, null, new ToolError(code, text, usage), [], {
    stderr: [text + " " + usage],
    exitCode: 1,
  });
}

// Missing, unreadable and invalid UTF-8 logs become null, which marks the sample incomplete.
function readLog(path: string, decoder: TextDecoder): string | null {
  try {
    return decoder.decode(readFileSync(path));
  } catch {
    return null;
  }
}

function classify(args: string[]): ToolResult {
  let complete: boolean;
  let signaturePath: string | undefined;
  let files: string[];
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { complete: { type: "boolean" }, signatures: { type: "string" } },
    });
    complete = values.complete ?? false;
    signaturePath = values.signatures;
    files = positionals;
  } catch (error) {
    return failure("CI_CLASSIFY_USAGE", message(error));
  }
  let extra: FailureSignature[] = [];
  if (signaturePath !== undefined) {
    let text: string;
    try {
      text = readFileSync(signaturePath, "utf8");
    } catch (error) {
      return failure("CI_CLASSIFY_CONFIG", "Cannot read " + signaturePath + ": " + message(error));
    }
    try {
      extra = parseSignatures(JSON.parse(text) as unknown);
    } catch (error) {
      return failure("CI_CLASSIFY_CONFIG", message(error));
    }
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const logs: (string | null)[] = [];
  for (const file of files) logs.push(readLog(file, decoder));
  const result = classifyFailure({ complete, logs }, extra);
  return new ToolResult(result, JSON.stringify(result), null, [], { stderr: [result.summary] });
}

export function run(args: string[]): Promise<unknown> {
  return Promise.resolve(classify(args));
}
