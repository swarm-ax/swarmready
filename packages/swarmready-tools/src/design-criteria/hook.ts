import { readSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { readOptional, recordBytes } from "../shared/files.ts";
import { ToolError, ToolResult } from "../shared/output.ts";
import { checkDesignMarkdown } from "./check.ts";
import type { loadDesignCriteria } from "./config.ts";
import { matchesGlob } from "./glob.ts";
import type { CheckResult } from "./types.ts";

export function usage(message: string, action = "Run swarmready help design-criteria."): ToolError {
  return new ToolError("DESIGN_CRITERIA_USAGE", message, action);
}

export function readDesign(path: string): string {
  const action = "Pass a readable regular UTF-8 file of at most " + recordBytes + " bytes.";
  const text = readOptional(path, (message) => usage(message, action));
  if (text === undefined) throw usage("Cannot find " + path + ".", action);
  return text;
}

export function readInput(): string {
  const bytes = Buffer.alloc(recordBytes + 1);
  const action = "Pass UTF-8 input of at most " + recordBytes + " bytes on stdin.";
  let length = 0;
  try {
    while (length < bytes.length) {
      const count = readSync(0, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > recordBytes) throw new Error("Stdin exceeds the size limit.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } catch {
    throw usage("Cannot read bounded UTF-8 stdin.", action);
  }
}

export function findings(files: CheckResult[], limit = 10, exitCode: 0 | 1 | 2 = 1): ToolResult {
  const data = { files };
  const lines: string[] = [];
  let action: string | undefined;
  for (const file of files) {
    for (const diagnostic of file.diagnostics) {
      action ??= diagnostic.action;
      if (lines.length < limit)
        lines.push(
          `${file.file}:${diagnostic.line}: swarmready(design-criteria): ${diagnostic.message}`,
        );
    }
  }
  if (action === undefined) return new ToolResult(data);
  const error = new ToolError(
    "DESIGN_CRITERIA_INCOMPLETE",
    "Design criteria are incomplete.",
    action,
  );
  return new ToolResult(data, null, error, [], { stderr: [...lines, action], exitCode });
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function hookPath(): string | undefined {
  const input = readInput();
  try {
    const payload: unknown = JSON.parse(input);
    if (field(payload, "hook_event_name") !== "PostToolUse") return undefined;
    const tool = field(payload, "tool_name");
    if (tool !== "Write" && tool !== "Edit" && tool !== "MultiEdit") return undefined;
    const nested = field(payload, "tool_input");
    return [
      field(nested, "file_path"),
      field(nested, "path"),
      field(payload, "file_path"),
      field(payload, "path"),
    ].find((path): path is string => typeof path === "string" && path !== "");
  } catch {
    throw usage("Invalid hook JSON.", "Pass the PostToolUse JSON payload on stdin.");
  }
}

export function checkerConfig(
  config: ReturnType<typeof loadDesignCriteria>,
): Parameters<typeof checkDesignMarkdown>[1] {
  return { ...config, disabled: config.disabled.map(({ id, source }) => ({ id, source })) };
}

export function checkHook(
  file: string,
  cwd: string,
  root: string,
  config: ReturnType<typeof loadDesignCriteria>,
  advisory: boolean,
): ToolResult {
  const path = resolve(cwd, file);
  const repoPath = relative(root, path);
  const inside =
    repoPath !== "" && repoPath !== ".." && !repoPath.startsWith("../") && !isAbsolute(repoPath);
  const matches = [...config.designPaths, ...config.hookPaths].some((pattern) =>
    isAbsolute(pattern) ? matchesGlob(pattern, path) : inside && matchesGlob(pattern, repoPath),
  );
  return findings(
    matches ? [checkDesignMarkdown(readDesign(path), checkerConfig(config), { file })] : [],
    3,
    advisory ? 0 : 2,
  );
}
