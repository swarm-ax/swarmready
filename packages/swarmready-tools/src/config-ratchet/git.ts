import { spawnGitSync } from "../shared/git.ts";

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_LITERAL_PATHSPECS = "0";
  env.GIT_GLOB_PATHSPECS = "0";
  env.GIT_NOGLOB_PATHSPECS = "0";
  env.GIT_ICASE_PATHSPECS = "0";
  return env;
}

function git(args: string[], fix: string, allowMissing = false): string {
  const result = spawnGitSync(args, {
    env: gitEnv(),
    maxBuffer: 128 * 1024 * 1024,
    timeout: 10_000,
  });
  if (allowMissing && result.status === 1) return "";
  if (result.status !== 0) throw new Error(fix);
  return result.stdout;
}

export function repositoryRoot(): string {
  return git(
    ["rev-parse", "--show-toplevel"],
    "Run swarmready-config-ratchet from a Git checkout.",
  ).replace(/\r?\n$/u, "");
}

export function revisions(ref: string): { base: string; head: string } {
  const checkout = "Run swarmready-config-ratchet from a Git checkout with a committed HEAD.";
  const resolve = (name: string) =>
    git(
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`],
      checkout,
      true,
    ).trim();
  const head = resolve("HEAD");
  if (head === "") throw new Error(checkout);
  const target = resolve(ref);
  const base = target === "" ? "" : git(["merge-base", target, head], checkout, true).trim();
  if (base !== "") return { base, head };
  const shallow = git(["rev-parse", "--is-shallow-repository"], checkout).trim() === "true";
  const fetch = shallow ? "git fetch --unshallow origin" : "git fetch origin";
  throw new Error(
    `Cannot find the merge base for --base ${JSON.stringify(ref)}. Run ${fetch} '+refs/heads/*:refs/remotes/origin/*', then pass the fetched target ref or commit to --base.`,
  );
}

export function readBlob(commit: string, file: string): string | undefined {
  const location = `${commit}:${file}`;
  const fix = `Cannot read ${JSON.stringify(location)}. Restore the Git object or fetch the target history, then rerun.`;
  const entry = git(
    ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", commit, "--", file],
    fix,
  );
  if (entry === "") return;
  if (!/^100(?:644|755) blob /u.test(entry)) {
    throw new Error(
      `${JSON.stringify(location)} must be a regular file. Commit the contents directly at this path.`,
    );
  }
  return git(["cat-file", "blob", location], fix);
}

export type TreeEntry = { mode: string; oid: string };

export function treeEntries(
  commit: string,
  paths: Set<string>,
  includeSymlinks: boolean,
): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  const tree = git(
    ["ls-tree", "-rz", "--full-tree", commit],
    "Cannot list tracked ignore files. Restore the Git tree or fetch the target history, then rerun.",
  );
  for (const entry of tree.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const path = entry.slice(tab + 1);
    const [mode = "", , oid = ""] = entry.slice(0, tab).split(" ");
    if (paths.has(path) || (includeSymlinks && mode === "120000")) entries.set(path, { mode, oid });
  }
  return entries;
}

export function readTreeBlob(entry: TreeEntry | undefined, path: string): string | undefined {
  if (entry === undefined) return;
  if (entry.mode !== "100644" && entry.mode !== "100755") {
    throw new Error(
      `${JSON.stringify(path)} must be a regular file. Commit the contents directly at this path.`,
    );
  }
  return git(
    ["cat-file", "blob", entry.oid],
    `Cannot read ${JSON.stringify(path)}. Restore the Git object or fetch the target history, then rerun.`,
  );
}

function treePaths(base: string, head: string, patterns: string[]): string[] {
  return git(
    [
      "diff-tree",
      "-r",
      "--no-commit-id",
      "--no-renames",
      "--no-relative",
      "--ignore-submodules=none",
      "--name-only",
      "-z",
      base,
      head,
      "--",
      ...patterns,
    ],
    "Cannot list changed paths. Restore the Git tree or fetch the target history, then rerun.",
  )
    .split("\0")
    .filter(Boolean);
}

export function emptyTree(): string {
  return git(
    ["hash-object", "-t", "tree", "--stdin"],
    "Cannot determine the empty Git tree. Run swarmready-config-ratchet from a Git checkout.",
  ).trim();
}

export function nestedConfigs(empty: string, commit: string): string[] {
  return treePaths(empty, commit, [":(glob)**/.oxlintrc.json", ":(glob)**/.oxlintrc.jsonc"]).filter(
    (file) => file.includes("/"),
  );
}

export function changedPaths(base: string, head: string): Set<string> {
  return new Set(base === head ? [] : treePaths(base, head, []));
}

export function addedFragments(base: string, head: string, directory: string): string[] {
  return git(
    [
      "--literal-pathspecs",
      "diff",
      "--no-renames",
      "--diff-filter=A",
      "--no-relative",
      "--name-only",
      "-z",
      base,
      head,
      "--",
      directory,
    ],
    `Cannot list exception fragments in ${JSON.stringify(directory)}. Fetch the target history, then rerun.`,
  )
    .split("\0")
    .filter((file) => file.endsWith(".json"))
    .sort();
}
