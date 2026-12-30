import { shellQuote, ToolError, type Warning } from "../shared/output.ts";
import type { BranchPublicationMode, Options } from "./gate.ts";
import { InspectionTimeoutError, type GitInspection } from "./git.ts";
import { validDisposable, type IgnoredPolicy } from "./ignored-policy.ts";
import { sanitizeDiagnostic } from "./setup-config.ts";
import { StalledWitnessError } from "./witness-context.ts";

const configPath = ".swarmready/worktree.json";
const maxBytes = 65_536;
const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const unsafeChars = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
class RepoConfigError extends Error {}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type RepoIgnored = Pick<IgnoredPolicy, "disposable" | "copiedConfig" | "evidence" | "unknownBytes">;
export interface RepoWorktreeConfig {
  readonly version: 1;
  readonly ignored?: RepoIgnored | undefined;
  readonly branchPublication?: BranchPublicationMode | undefined;
}

interface ConfigRef {
  ref: string;
  branch: string;
  remote: string | undefined;
}
interface ConfigCommit extends ConfigRef {
  commitOid: string;
  shortSha: string;
}
export type RepoWorktreeConfigResult =
  | { status: "unresolved"; detail: string }
  | ({ status: "missing-ref" } & ConfigRef)
  | ({ status: "absent" } & ConfigCommit)
  | ({ status: "ok"; blobOid: string; config: RepoWorktreeConfig } & ConfigCommit)
  | { status: "invalid"; ref?: string; shortSha?: string; remote?: string; detail: string };

function validRepoBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "@" &&
    !/^(?:[-/.]|refs\/)/u.test(name) &&
    !/(?:[/.]|\.lock)$/u.test(name) &&
    !/\/\/|\.\.|@\{|\/\.|\.lock\//u.test(name) &&
    !/[ ~^:?*[\\]/u.test(name) &&
    !unsafeChars.test(name)
  );
}

function diagnostic(value: string): string {
  return sanitizeDiagnostic(value.replace(/[\p{Cs}\u2028\u2029]/gu, " "));
}

function closedObject(value: unknown, where: string, keys: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new RepoConfigError(where + " must be an object");
  for (const key of Object.getOwnPropertyNames(value))
    if (!keys.includes(key))
      throw new RepoConfigError(where + " contains unknown key " + shellQuote(diagnostic(key)));
  return value as Record<string, unknown>;
}

function validIgnoredPattern(value: string): boolean {
  return (
    value.trim() !== "" &&
    !unsafeChars.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function patterns(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new RepoConfigError("ignored." + field + " must be an array");
  const disposable = field === "disposable";
  const result: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item === "string") {
      const pattern = String(item);
      if (validIgnoredPattern(pattern) && (!disposable || validDisposable(pattern))) {
        result.push(pattern);
        continue;
      }
    }
    throw new RepoConfigError("invalid pattern in ignored." + field + "[" + result.length + "]");
  }
  return result;
}

function parsePublication(value: unknown): BranchPublicationMode | undefined {
  if (value === undefined) return undefined;
  if (value === "exact-pr") return "exact-pr";
  if (value === "remote-reachable") return "remote-reachable";
  throw new RepoConfigError("branchPublication must be exact-pr or remote-reachable");
}

function parseByteLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    // Keep the conversion explicit at the boundary with dynamically parsed JSON.
    const bytes = Number(String(value));
    if (Number.isSafeInteger(bytes) && bytes >= 0) return bytes;
  }
  throw new RepoConfigError("ignored.unknownBytes must be a nonnegative safe integer");
}

export function parseRepoWorktreeConfig(text: string): RepoWorktreeConfig {
  if (text.startsWith("\uFEFF")) throw new RepoConfigError("UTF-8 BOM is forbidden");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RepoConfigError("invalid JSON");
  }
  const root = closedObject(value, "config", ["version", "ignored", "branchPublication"]);
  if (root.version !== 1) throw new RepoConfigError("version must be 1");
  const branchPublication = parsePublication(root.branchPublication);
  let ignored: RepoIgnored | undefined;
  if (Object.hasOwn(root, "ignored")) {
    const fields = closedObject(root.ignored, "ignored", [
      "disposable",
      "copiedConfig",
      "evidence",
      "unknownBytes",
    ]);
    ignored = {
      evidence: patterns(fields.evidence, "evidence"),
      disposable: patterns(fields.disposable, "disposable"),
      copiedConfig: patterns(fields.copiedConfig, "copiedConfig"),
      unknownBytes: parseByteLimit(fields.unknownBytes),
    };
  }
  return { version: 1, ignored, branchPublication };
}

function selectRemote(config: Buffer, trustedRemotes?: ReadonlyMap<string, string>) {
  const remotes = new Set<string>();
  let hasInvalidRemote = false;
  // Git config subsections are byte strings. Decode only remote names.
  for (const key of config.toString("latin1").split("\0")) {
    if (key === "remote.url" || !key.startsWith("remote.") || !key.endsWith(".url")) continue;
    const raw = key.slice("remote.".length, -".url".length);
    try {
      const name = utf8.decode(Buffer.from(raw, "latin1"));
      if (name !== "" && !name.startsWith("-") && validRepoBranchName("remote/" + name)) {
        remotes.add(name);
        continue;
      }
    } catch {
      // A malformed remote name cannot select a ref.
    }
    hasInvalidRemote = true;
  }
  if (remotes.size === 0) return hasInvalidRemote ? undefined : null;
  if (remotes.has("origin")) return "origin";
  if (trustedRemotes !== undefined && trustedRemotes.size > 0) {
    if (trustedRemotes.size === 1)
      for (const name of remotes) if (trustedRemotes.has(name)) return name;
    return undefined;
  }
  return !hasInvalidRemote && remotes.size === 1 ? [...remotes][0] : undefined;
}

async function exactRef(
  git: GitInspection,
  repo: string,
  ref: string,
): Promise<string[] | undefined> {
  const raw = await git(repo, [
    "-c",
    "core.commitGraph=false",
    "for-each-ref",
    "--format=%(refname)%09%(objecttype)%09%(objectname)%09%(symref)",
    ref,
  ]);
  const matches = utf8
    .decode(raw)
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((fields) => fields[0] === ref);
  if (matches.length > 1) throw new RepoConfigError("duplicate ref records");
  const fields = matches[0];
  if (fields !== undefined && fields.length !== 4)
    throw new RepoConfigError("malformed ref record");
  return fields;
}

async function treeEntry(git: GitInspection, repo: string, parent: string, path: string) {
  // A single top-level path selects the entry itself. The -d flag hides non-trees.
  const raw = await git(repo, [
    "--literal-pathspecs",
    "ls-tree",
    "-l",
    "-z",
    "--full-tree",
    parent,
    "--",
    path,
  ]);
  if (raw.length === 0) return undefined;
  const entry = /^(\d{6}) (tree|blob|commit) ([0-9a-f]+) +(-|\d+)\t([^\0]+)\0$/u.exec(
    utf8.decode(raw),
  );
  const [, mode, type, oid, size, name] = entry ?? [];
  if (oid === undefined || oid.length !== parent.length || size === undefined || name !== path)
    throw new RepoConfigError("malformed tree entry for " + path);
  if (mode === "120000") throw new RepoConfigError(path + " is a symbolic link");
  return { mode, type, oid, size };
}

type RepoConfigSource = Pick<Options, "repo" | "defaultBranch" | "trustedRemotes"> & {
  git: GitInspection;
};
export async function readRepoWorktreeConfig({
  repo,
  defaultBranch,
  trustedRemotes,
  git,
}: RepoConfigSource): Promise<RepoWorktreeConfigResult> {
  if (defaultBranch !== undefined && !validRepoBranchName(defaultBranch))
    return { status: "unresolved", detail: "invalid --default-branch" };
  let ref: string | undefined;
  let selectedRemote: string | undefined;
  let shortSha: string | undefined;
  let failure = "could not read configured remotes";
  try {
    const remote = selectRemote(
      await git(repo, ["config", "--null", "--name-only", "--list"]),
      trustedRemotes,
    );
    if (remote === undefined)
      return {
        status: "unresolved",
        detail: "select a single configured --trusted-remote when origin is absent",
      };
    selectedRemote = remote ?? undefined;
    const prefix = remote === null ? "refs/heads/" : "refs/remotes/" + remote + "/";
    let branch = defaultBranch;
    if (branch === undefined) {
      if (remote === null)
        return { status: "unresolved", detail: "no remote and no --default-branch" };
      ref = prefix + "HEAD";
      failure = "could not read remote HEAD";
      const target = (await exactRef(git, repo, ref))?.[3];
      branch = target?.startsWith(prefix) === true ? target.slice(prefix.length) : undefined;
      if (branch === undefined || branch === "HEAD" || !validRepoBranchName(branch))
        return {
          status: "unresolved",
          detail: diagnostic(ref + " is unset and --default-branch was omitted"),
        };
    }
    ref = prefix + branch;
    failure = "could not resolve ref";
    const source = { ref, branch, remote: remote ?? undefined };
    const fields = await exactRef(git, repo, ref);
    if (fields === undefined) return { status: "missing-ref", ...source };
    const [, type, commitOid, symref] = fields;
    if (commitOid !== undefined && oidPattern.test(commitOid)) shortSha = commitOid.slice(0, 12);
    if (symref !== "" || type !== "commit" || commitOid === undefined || shortSha === undefined)
      throw new RepoConfigError("ref must point directly to a commit");
    const absent: Extract<RepoWorktreeConfigResult, { status: "absent" }> = {
      status: "absent",
      commitOid,
      shortSha,
      ref,
      branch,
      remote: selectedRemote,
    };
    failure = "could not inspect .swarmready";
    const dir = await treeEntry(git, repo, commitOid, ".swarmready");
    if (dir === undefined) return absent;
    if (dir.mode !== "040000" || dir.type !== "tree")
      throw new RepoConfigError(".swarmready must be a directory");
    failure = "could not inspect " + configPath;
    const blob = await treeEntry(git, repo, dir.oid, "worktree.json");
    if (blob === undefined) return absent;
    if ((blob.mode !== "100644" && blob.mode !== "100755") || blob.type !== "blob")
      throw new RepoConfigError(configPath + " must be a regular file");
    const size = Number(blob.size);
    if (!Number.isSafeInteger(size) || size > maxBytes)
      throw new RepoConfigError(configPath + " must have a known size of at most 65536 bytes");
    failure = "could not read the policy blob";
    const raw = await git(repo, ["cat-file", "blob", blob.oid]);
    if (raw.length !== size)
      throw new RepoConfigError("policy blob size differs from its tree entry");
    failure = "invalid UTF-8 in " + configPath;
    const config = parseRepoWorktreeConfig(utf8.decode(raw));
    return {
      status: "ok",
      blobOid: blob.oid,
      config,
      commitOid,
      shortSha,
      ref,
      branch,
      remote: selectedRemote,
    };
  } catch (error) {
    if (error instanceof InspectionTimeoutError || error instanceof StalledWitnessError)
      throw error;
    const reason = error instanceof RepoConfigError ? error.message : failure;
    const where =
      ref === undefined ? configPath : ref + (shortSha === undefined ? "" : " (" + shortSha + ")");
    return {
      status: "invalid",
      ...(ref === undefined ? {} : { ref }),
      ...(shortSha === undefined ? {} : { shortSha }),
      ...(selectedRemote === undefined ? {} : { remote: selectedRemote }),
      detail: diagnostic(where + ": " + reason),
    };
  }
}

export async function loadRepoWorktreeConfig(
  source: RepoConfigSource,
  onInvalid?: "keep",
): Promise<RepoWorktreeConfigResult> {
  const result = await readRepoWorktreeConfig(source);
  if (result.status === "invalid" && onInvalid !== "keep")
    throw new ToolError("WORKTREE_CONFIG", result.detail, repoConfigFix(result.remote));
  return result;
}

export function repoConfigFix(remote: string | undefined): string {
  const fetch = remote === undefined ? "" : " and run git fetch -- " + shellQuote(remote);
  return "Fix " + configPath + " on the default branch" + fetch + ", then rerun.";
}

export interface RepoConfigPin {
  readonly ref: string | undefined;
  readonly blobOid: string | undefined;
}

export function repoConfigPin(result: RepoWorktreeConfigResult | undefined): RepoConfigPin {
  return {
    ref: result === undefined || result.status === "unresolved" ? undefined : result.ref,
    blobOid: result?.status === "ok" ? result.blobOid : undefined,
  };
}

type PolicyOptions = Pick<
  Options,
  "ignored" | "branchPublication" | "remoteReachability" | "detached"
>;
export function mergeRepoWorktreeConfig(
  cli: PolicyOptions,
  repo?: RepoWorktreeConfig,
): {
  ignored: IgnoredPolicy;
  branchPublication: BranchPublicationMode;
  warning: Warning | undefined;
} {
  const local = cli.ignored;
  const policy = repo?.ignored;
  const skipped =
    cli.branchPublication === undefined &&
    repo?.branchPublication === "remote-reachable" &&
    cli.remoteReachability === "local-tracking";
  const evidence = [...new Set([...(policy?.evidence ?? []), ...(local?.evidence ?? [])])];
  const ignored: IgnoredPolicy = {
    evidence: evidence.length > 0 ? evidence : undefined,
    disposable: local?.disposable ?? policy?.disposable,
    copiedConfig: local?.copiedConfig ?? policy?.copiedConfig,
    unknownBytes: local?.unknownBytes ?? policy?.unknownBytes,
    classifyCommand: local?.classifyCommand,
    exportCommand: local?.exportCommand,
  };
  const branchPublication: BranchPublicationMode =
    cli.branchPublication ?? (skipped ? "exact-pr" : (repo?.branchPublication ?? "exact-pr"));
  const warning: Warning | undefined =
    skipped && cli.detached !== true
      ? {
          code: "repo-config-branch-publication-skipped",
          message:
            "Using exact-pr with local-tracking. Pass --branch-publication remote-reachable explicitly or configure --trusted-remote and use --remote-reachability trusted-remote.",
        }
      : undefined;
  return { ignored, branchPublication, warning };
}

type MissingConfig = Extract<
  RepoWorktreeConfigResult,
  { status: "absent" | "missing-ref" | "unresolved" }
>;
export function repoConfigMissingWarning(result: MissingConfig): Warning {
  let message: string;
  if (result.status === "unresolved") {
    message = `Could not resolve a ref for ${configPath} (${result.detail}); pass --default-branch or configure a remote HEAD.`;
  } else {
    const { ref, remote } = result;
    message =
      result.status === "missing-ref"
        ? `No ref ${ref} for ${configPath}; pass --default-branch.`
        : `No ${configPath} at ${ref} (${result.shortSha}); commit one on ${shellQuote(diagnostic(result.branch))}.`;
    if (remote !== undefined)
      message += ` Run git fetch -- ${shellQuote(diagnostic(remote))} if stale.`;
  }
  return {
    code: "repo-config-missing",
    message: diagnostic(message + " You can also pass --ignored-disposable."),
  };
}
