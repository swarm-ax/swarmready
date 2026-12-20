import { shellQuote, ToolError } from "../shared/output.ts";

export interface IgnoredPolicy {
  evidence?: string[] | undefined;
  disposable?: string[] | undefined;
  copiedConfig?: string[] | undefined;
  unknownBytes?: number | undefined;
  classifyCommand?: string | undefined;
  exportCommand?: string | undefined;
}

export function emptyIgnoredPolicy(): IgnoredPolicy {
  return {
    evidence: undefined,
    disposable: undefined,
    copiedConfig: undefined,
    unknownBytes: undefined,
    classifyCommand: undefined,
    exportCommand: undefined,
  };
}

export const ignoredFlags = [
  "--ignored-evidence GLOB",
  "--ignored-disposable GLOB",
  "--ignored-copied-config GLOB",
  "--unknown-ignored-bytes N",
  "--classify-command CMD",
  "--export-command CMD",
];

// A disposable glob needs a literal directory. A root-level literal file is safe.
export function validDisposable(pattern: string): boolean {
  if (!pattern.trim() || /\p{Cc}/u.test(pattern)) return false;
  const parts = pattern.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  const star = pattern.indexOf("*");
  return star < 0 || (parts.length > 1 && star > pattern.lastIndexOf("/"));
}

export function disposableError(value: string): ToolError {
  return new ToolError(
    "WORKTREE_CONFIG",
    "Invalid --ignored-disposable " + JSON.stringify(value) + ".",
    "Use a relative file path or a literal directory with a final glob such as --ignored-disposable 'cache/*'.",
  );
}

export function ignoredOption(policy: IgnoredPolicy, flag: string, value: string): boolean {
  if (flag === "--ignored-disposable") {
    if (!validDisposable(value)) throw disposableError(value);
    (policy.disposable ??= []).push(value);
    return true;
  }
  if (!value.trim() || /[\r\n]/u.test(value)) return false;
  if (flag === "--classify-command") policy.classifyCommand = value;
  else if (flag === "--export-command") policy.exportCommand = value;
  else if (flag === "--unknown-ignored-bytes") {
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) return false;
    policy.unknownBytes = Number(value);
  } else {
    if (value.split("/").some((part) => !part || part === "." || part === "..")) return false;
    if (flag === "--ignored-evidence") (policy.evidence ??= []).push(value);
    else if (flag === "--ignored-copied-config") (policy.copiedConfig ??= []).push(value);
    else return false;
  }
  return true;
}

export function ignoredRetry(policy: IgnoredPolicy = emptyIgnoredPolicy()): string[] {
  const args: string[] = [];
  for (const pattern of policy.evidence ?? []) args.push("--ignored-evidence", shellQuote(pattern));
  for (const pattern of policy.disposable ?? [])
    args.push("--ignored-disposable", shellQuote(pattern));
  for (const pattern of policy.copiedConfig ?? [])
    args.push("--ignored-copied-config", shellQuote(pattern));
  if (policy.unknownBytes !== undefined)
    args.push("--unknown-ignored-bytes", String(policy.unknownBytes));
  if (policy.classifyCommand !== undefined)
    args.push("--classify-command", shellQuote(policy.classifyCommand));
  if (policy.exportCommand !== undefined)
    args.push("--export-command", shellQuote(policy.exportCommand));
  return args;
}
