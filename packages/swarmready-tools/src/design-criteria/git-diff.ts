import { readGitBytes, spawnGitSync } from "../shared/git.ts";
import { ToolError } from "../shared/output.ts";
import { matchesGlob } from "./glob.ts";

function git(cwd: string, args: string[], action: string): string {
  const result = spawnGitSync(args, { cwd });
  const fallback = result.errorMessage ?? "Git could not read the design files.";
  if (result.status !== 0)
    throw new ToolError("DESIGN_CRITERIA_USAGE", result.stderr.trim() || fallback, action);
  return result.stdout;
}

export function changedDesigns(
  cwd: string,
  patterns: readonly string[],
  ref?: string,
): { root: string; files: string[] } {
  const action = "Run git status and pass a valid --repo-dir and --changed-from ref or --staged.";
  if (ref !== undefined && (ref === "" || ref.startsWith("-")))
    throw new ToolError("DESIGN_CRITERIA_USAGE", "Invalid --changed-from ref.", action);
  const root = git(cwd, ["rev-parse", "--show-toplevel"], action).replace(/\r?\n$/u, "");
  const revision = ref === undefined ? ["--cached"] : ["--end-of-options", ref];
  const flags = ["diff", "--no-ext-diff", "--no-renames", "--name-only", "--diff-filter=AM", "-z"];
  const files = git(root, [...flags, ...revision, "--"], action)
    .split("\0")
    .filter((path) => path !== "" && patterns.some((pattern) => matchesGlob(pattern, path)));
  return { root, files };
}

export function readStaged(root: string, file: string, limit: number): string {
  const action = "Stage a regular UTF-8 design file of at most " + limit + " bytes.";
  const entry = git(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", file], action);
  const oid = /^100(?:644|755) ([a-f0-9]+) 0\t/u.exec(entry)?.[1];
  if (oid === undefined)
    throw new ToolError("DESIGN_CRITERIA_USAGE", "Invalid staged design: " + file, action);
  try {
    const bytes = readGitBytes(["cat-file", "blob", oid], root, limit);
    if (bytes.length > limit) throw new Error("Staged design exceeds the size limit.");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ToolError(
      "DESIGN_CRITERIA_USAGE",
      "Cannot read staged UTF-8 design: " + file,
      action,
    );
  }
}
