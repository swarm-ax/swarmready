import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  writeRecord,
  fingerprint,
  gitContext,
  originUrl,
  ToolError,
  worktreePaths,
} from "../shared/index.ts";
import { record } from "./records.ts";
import { resolveStoreRoot } from "./root.ts";
import type { ActorMetadata, DurableRunOptions, EvidenceManifestV2, StoreConfig } from "./types.ts";

export function refuse(code: string, reason: string, action: string): never {
  throw new ToolError(code, reason, action);
}

export function cancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true)
    refuse(
      "EVIDENCE_CANCELLED",
      "Evidence write cancelled.",
      "Retry with a signal that is not aborted.",
    );
}

export function flush(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function checkDir(path: string): void {
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.())
    refuse(
      "EVIDENCE_UNSAFE_ROOT",
      "Unsafe evidence directory " + path + ".",
      "Use an owned directory with mode 0700 and no symlinks.",
    );
}

export function subdir(start: string, ...segments: string[]): string {
  let parent = start;
  for (const name of segments) {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
      refuse(
        "EVIDENCE_UNSAFE_ROOT",
        "Invalid evidence path component.",
        "Use a single nonempty path segment.",
      );
    const path = join(parent, name);
    if (mkdirSync(path, { recursive: true, mode: 0o700 }) !== undefined) flush(parent);
    checkDir(path);
    parent = path;
  }
  return parent;
}

const OPEN_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Producer output can hold read-only directories. Open each one without
// following links and make it owner-writable so recursive removal works.
function relax(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, OPEN_DIR);
  } catch {
    return;
  }
  try {
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) relax(path);
  }
}

export function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
  }
  relax(path);
  rmSync(path, { recursive: true, force: true });
}

/** Filesystem probes that tests can replace. */
export interface Probes {
  device?: (path: string) => number;
  statfs?: (path: string) => { type: number; bsize: number; blocks: number; bavail: number };
}

// Linux statfs magic numbers for NFS, SMB, CIFS, SMB2, AFS, Ceph and 9P.
const NETWORK = new Set([
  0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x5346414f, 0x00c36400, 0x01021997,
]);

function filesystem(path: string, probes: Probes) {
  const stats = (probes.statfs ?? statfsSync)(path);
  // macOS reports no comparable type numbers, so detection there is best-effort.
  const type = stats.type >>> 0;
  if (process.platform === "linux" && NETWORK.has(type))
    refuse(
      "EVIDENCE_UNSUPPORTED_FILESYSTEM",
      "Evidence store " +
        path +
        " is on a network filesystem (statfs type 0x" +
        type.toString(16) +
        ").",
      "Set AGENT_EVIDENCE_ROOT to a directory on a local filesystem.",
    );
  return stats;
}

export function storeRoot(
  config: StoreConfig,
  probes: Probes = {},
  rootFromConfig = false,
  readOnly = false,
): string {
  const root = resolveStoreRoot(config.root, rootFromConfig);
  let ancestor = root;
  while (!present(ancestor)) ancestor = dirname(ancestor);
  for (let path = realpathSync(ancestor); ; path = dirname(path)) {
    if (present(join(path, ".git")))
      refuse(
        "EVIDENCE_UNSAFE_ROOT",
        "Evidence root inside a Git checkout.",
        "Set AGENT_EVIDENCE_ROOT outside all worktrees.",
      );
    if (path === dirname(path)) break;
  }
  if (!readOnly) mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDir(root);
  filesystem(root, probes);
  return realpathSync(root);
}

const SEGMENT = /^[a-z0-9._-]+$/u;

export function validKey(key: string): boolean {
  if (/^local-[a-f0-9]{12}$/u.test(key)) return true;
  const parts = key.split("/");
  return (
    parts.length >= 2 &&
    parts[0]?.startsWith("local-") !== true &&
    parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..")
  );
}

/**
 * Normalize a caller-supplied key. Only explicit keys expand shorthand: a
 * two-segment key is `owner/repo` unless its first segment has a dot, which
 * makes it a host.
 */
export function explicitKey(input: string, defaultHost = "github.com"): string {
  const lower = input.toLowerCase();
  const parts = lower.split("/");
  const key =
    parts.length === 2 && parts[0]?.includes(".") !== true
      ? defaultHost.toLowerCase() + "/" + lower
      : lower;
  if (!validKey(key))
    refuse(
      "EVIDENCE_USAGE",
      "Invalid repository key " + JSON.stringify(input) + ".",
      "Pass <host>/<path>, owner/repo or local-<sha12> with segments matching [a-z0-9._-].",
    );
  return key;
}

/** Derive `<host>/<path...>` from an origin URL, or undefined for hostless remotes. */
export function remoteKey(remote: string): string | undefined {
  let url: URL;
  try {
    url = new URL(
      remote.includes("://") ? remote : remote.replace(/^(?:[^@/]+@)?([^:/]+):/u, "ssh://$1/"),
    );
  } catch {
    return undefined;
  }
  if (!url.hostname) return undefined;
  const path = url.pathname
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "");
  const key = (url.hostname + "/" + path).toLowerCase();
  if (!validKey(key))
    refuse(
      "EVIDENCE_USAGE",
      "Origin URL has no representable repository key.",
      'Select a repository with --repo <host>/<owner>/<repo> or openRepo("<host>/<owner>/<repo>").',
    );
  return key;
}

function checkout(worktree: string) {
  try {
    return gitContext(worktree);
  } catch {
    return refuse(
      "EVIDENCE_USAGE",
      "Cannot resolve a Git checkout at " + worktree + ".",
      'Pass a path inside a checkout with a commit, or select the repository with --repo <host>/<owner>/<repo> or openRepo("<host>/<owner>/<repo>").',
    );
  }
}

export interface Binding {
  repo: string;
  worktree: string | null;
}

/** The origin key of a checkout, or `local-<sha12>` of its common directory. */
function checkoutKey(git: { topLevel: string; commonDir: string }): string {
  const remote = originUrl(git.topLevel);
  return (
    (remote === undefined ? undefined : remoteKey(remote)) ??
    "local-" + fingerprint(realpathSync(git.commonDir)).slice(0, 12)
  );
}

export function bindRepo(selector: string | { worktree: string }, config: StoreConfig): Binding {
  if (typeof selector === "string")
    return { repo: explicitKey(selector, config.defaultHost), worktree: null };
  const git = checkout(selector.worktree);
  return { repo: checkoutKey(git), worktree: realpathSync(git.topLevel) };
}

/** Create or validate the repo marker, refusing keys nested in another repo. */
export function repoDir(root: string, repo: string, readOnly = false): string {
  const segments = repo.split("/");
  for (let i = 1; i < segments.length; i++)
    if (present(join(root, "v2", ...segments.slice(0, i), ".repo.json")))
      refuse(
        "EVIDENCE_UNSAFE_ROOT",
        "Repository key " + repo + " lies inside another repository directory.",
        "Open the enclosing repository key instead.",
      );
  let base: string;
  if (readOnly) {
    base = root;
    for (const name of ["v2", ...segments]) {
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
        refuse(
          "EVIDENCE_UNSAFE_ROOT",
          "Invalid evidence path component.",
          "Use a single nonempty path segment.",
        );
      base = join(base, name);
      checkDir(base);
    }
  } else {
    base = subdir(root, "v2", ...segments);
  }
  const marker = join(base, ".repo.json");
  if (!readOnly && !present(marker)) {
    if (readdirSync(base).some((name) => !name.startsWith(".")) && !present(marker))
      refuse(
        "EVIDENCE_UNSAFE_ROOT",
        "Repository key " + repo + " is a prefix of another repository key.",
        "Open the longer repository key instead.",
      );
    writeRecord(marker, JSON.stringify({ version: 1, repo }), "create");
  }
  let marked: unknown;
  try {
    marked = record(marker)?.repo;
  } catch {
    marked = undefined;
  }
  if (marked !== repo)
    refuse(
      "EVIDENCE_UNSAFE_ROOT",
      "Repo marker " + marker + " does not name " + repo + ".",
      "Restore the marker, or move that directory out of the store root.",
    );
  return base;
}

function firstEnv(names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

export function describe(
  options: DurableRunOptions,
  binding: Binding,
  config: StoreConfig,
  root: string,
  changeRequest: string | null,
): Pick<EvidenceManifestV2, "actor" | "source"> {
  if (options.repo !== undefined && explicitKey(options.repo, config.defaultHost) !== binding.repo)
    refuse(
      "EVIDENCE_USAGE",
      "Option repo " + options.repo + " conflicts with " + binding.repo + ".",
      'Omit repo, or call openRepo("' + options.repo + '") for that repository.',
    );
  // With an explicit key and no worktree, leave the source empty instead of reading cwd.
  const selected = options.worktree ?? binding.worktree;
  const git = selected === null ? undefined : checkout(selected);
  if (options.worktree !== undefined && git !== undefined) {
    const key = checkoutKey(git);
    if (key !== binding.repo)
      refuse(
        "EVIDENCE_USAGE",
        "Worktree " + options.worktree + " belongs to " + key + ", not " + binding.repo + ".",
        "Omit worktree, or call openRepo({ worktree: " + JSON.stringify(options.worktree) + " }).",
      );
  }
  if (
    git &&
    worktreePaths(git.topLevel).some((path) => root === path || root.startsWith(path + "/"))
  )
    refuse(
      "EVIDENCE_UNSAFE_ROOT",
      "Store inside a registered worktree.",
      "Set AGENT_EVIDENCE_ROOT outside Git.",
    );
  const source = {
    worktree: git ? realpathSync(git.topLevel) : null,
    branch: git?.branch ?? null,
    headSha: git?.head ?? null,
    initialChangeRequest: changeRequest,
  };
  const actor = resolveActor(config, options.actor);
  return { source, actor };
}

export function resolveActor(config: StoreConfig, actor?: ActorMetadata): ActorMetadata {
  return {
    agentRunId:
      actor?.agentRunId ??
      firstEnv(config.actorEnv?.agentRunId ?? ["AGENT_EVIDENCE_RUN_ID", "AO_RUN_ID"]),
    sessionId:
      actor?.sessionId ??
      firstEnv(config.actorEnv?.sessionId ?? ["AGENT_EVIDENCE_SESSION_ID", "T3CODE_THREAD_ID"]),
    harness: actor?.harness,
    role: actor?.role,
  };
}

function device(path: string) {
  return statSync(path).dev;
}

export function preflight(
  base: string,
  config: StoreConfig,
  estimate: number,
  probes: Probes = {},
): void {
  const getDevice = probes.device ?? device;
  const devices = ["incoming", "blobs", "runs", "quarantine", "trash"].map((name) =>
    getDevice(subdir(base, name)),
  );
  if (new Set(devices).size !== 1)
    refuse(
      "EVIDENCE_DEVICE_MISMATCH",
      "Evidence directories span devices.",
      "Move all store directories onto one filesystem.",
    );
  const { bsize, blocks, bavail } = filesystem(base, probes);
  const gb = 1e9;
  const floor =
    config.quotas?.diskHeadroomBytes ??
    Math.min(20, Math.max(2, Math.round((blocks * bsize * 0.05) / gb))) * gb;
  const required = estimate * 1.5 + floor;
  if (!Number.isSafeInteger(floor) || floor < 0)
    refuse(
      "EVIDENCE_CONFIG",
      "Invalid disk headroom.",
      "Set quotas.diskHeadroomBytes to nonnegative integer bytes.",
    );
  if (bavail * bsize < required)
    throw new ToolError(
      "EVIDENCE_DISK_HEADROOM",
      (bavail * bsize) / gb + " GB free, " + required / gb + " GB required.",
      "swarmready evidence prune --all --apply",
    );
}
