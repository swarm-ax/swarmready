import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

import { shellQuote, ToolError, type Warning } from "../shared/output.ts";
import type { BranchPublicationMode, Options } from "./gate.ts";
import { InspectionTimeoutError, type GitInspection } from "./git.ts";
import { validDisposable, type IgnoredPolicy } from "./ignored-policy.ts";
import { closeOnExec } from "./lock-dir.ts";
import { sanitizeDiagnostic } from "./setup-config.ts";
import { StalledWitnessError } from "./witness-context.ts";

const configPath = ".swarmready/worktree.json";
const swarmreadyTreeName = Buffer.from(".swarmready", "utf8");
const maxBytes = 65_536;
const maxGitConfigBytes = 4 * 1024 * 1024;
const maxPackedRefsBytes = 8 * 1024 * 1024;
const maxSimpleRefBytes = 512;
const simpleBranchPattern = /^[A-Za-z0-9._/-]+$/u;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
const fileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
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

function subPath(dir: string, name: string): string {
  return dir === "/" ? "/" + name : dir + "/" + name;
}

function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function isNoFollowDir(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, dirOpenFlags);
    return fstatSync(fd).isDirectory();
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readRegularNoFollow(path: string, limitBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fileReadFlags);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < 0 || opened.size > limitBytes) return undefined;
    const expected = opened.size;
    const buf = Buffer.alloc(expected);
    for (let offset = 0; offset < expected;) {
      const n = readSync(fd, buf, offset, expected - offset, null);
      if (n <= 0) return undefined;
      offset += n;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) return undefined;
    const after = fstatSync(fd);
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size)
      return undefined;
    return buf;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isSimpleRefSegment(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 255 ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.startsWith(".") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    !simpleBranchPattern.test(value)
  )
    return false;
  for (const segment of value.split("/")) {
    if (
      segment.length === 0 ||
      segment.startsWith(".") ||
      segment.endsWith(".") ||
      segment.endsWith(".lock")
    )
      return false;
  }
  return true;
}

interface FastConfigSelection {
  readonly remote: string | null;
  readonly oidLen: 40 | 64;
}

// Parse <common>/config strictly when standard files layout is active and no
// [include]/[includeIf] or worktreeConfig extension is configured. Any ambiguity,
// unsupported syntax, or error returns undefined so callers fall back to Git.
function readSimpleRemoteSelection(
  common: string,
  trustedRemotes?: ReadonlyMap<string, string>,
): FastConfigSelection | undefined {
  if (!common.startsWith("/") || !isNoFollowDir(common)) return undefined;
  if (!isAbsent(subPath(common, "reftable")) || !isAbsent(subPath(common, "config.worktree")))
    return undefined;
  const raw = readRegularNoFollow(subPath(common, "config"), maxGitConfigBytes);
  if (raw === undefined || raw.includes(0)) return undefined;
  let text: string;
  try {
    text = utf8.decode(raw);
    if (!Buffer.from(text, "utf8").equals(raw)) return undefined;
  } catch {
    return undefined;
  }
  if (text.includes("\\")) return undefined;
  let section = "";
  let subsection: string | undefined;
  let oidLen: 40 | 64 = 40;
  const remotes = new Set<string>();
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.replace(/\r$/u, "").trimStart();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    let inQuote = false;
    let commentAt = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '"') inQuote = !inQuote;
      else if (!inQuote && (ch === "#" || ch === ";")) {
        commentAt = i;
        break;
      }
    }
    if (inQuote) return undefined;
    const line = (commentAt >= 0 ? trimmed.slice(0, commentAt) : trimmed).trim();
    if (line === "") continue;
    if (line.startsWith("[")) {
      const match = /^\[([A-Za-z0-9-]+)(?:\s+"([^"\\]*)")?\]$/u.exec(line);
      if (match === null) return undefined;
      section = (match[1] ?? "").toLowerCase();
      subsection = match[2];
      if (section === "include" || section === "includeif") return undefined;
      continue;
    }
    if (section === "core" || section === "extensions" || section === "remote") {
      const eq = line.indexOf("=");
      if (eq <= 0) return undefined;
      const key = line.slice(0, eq).trim().toLowerCase();
      const val = line.slice(eq + 1).trim();
      if (section === "core") {
        if (key === "repositoryformatversion") {
          if (val !== "0" && val !== "1") return undefined;
        }
      } else if (section === "extensions") {
        if (val.includes('"')) return undefined;
        const lower = val.toLowerCase();
        if (key === "objectformat") {
          if (lower === "sha1") oidLen = 40;
          else if (lower === "sha256") oidLen = 64;
          else return undefined;
        } else if (key === "refstorage") {
          if (lower !== "files") return undefined;
        } else if (key === "relativeworktrees") {
          if (lower !== "true" && lower !== "false") return undefined;
        } else {
          // Including worktreeconfig or any unknown extension: fall back to Git.
          return undefined;
        }
      } else if (key === "promisor" || key === "partialclonefilter") {
        return undefined;
      } else if (key === "url" && subsection !== undefined) {
        if (
          subsection === "" ||
          subsection.startsWith("-") ||
          !validRepoBranchName("remote/" + subsection)
        )
          return undefined;
        remotes.add(subsection);
      }
    }
  }
  if (remotes.size === 0) return { remote: null, oidLen };
  if (remotes.has("origin")) return { remote: "origin", oidLen };
  if (trustedRemotes !== undefined && trustedRemotes.size > 0) {
    if (trustedRemotes.size === 1) {
      for (const name of remotes) if (trustedRemotes.has(name)) return { remote: name, oidLen };
    }
    return undefined;
  }
  return remotes.size === 1 ? { remote: [...remotes][0] as string, oidLen } : undefined;
}

function walkExistingNonSymlinkParents(
  common: string,
  dirSegments: readonly string[],
): "present" | "missing" | "fallback" {
  let cur = common;
  for (const seg of dirSegments) {
    cur = subPath(cur, seg);
    if (isNoFollowDir(cur)) continue;
    if (isAbsent(cur)) return "missing";
    return "fallback";
  }
  return "present";
}

function readLooseDirectOid(
  common: string,
  ref: string,
  oidLen: 40 | 64,
): { readonly status: "oid"; readonly oid: string } | { readonly status: "missing" | "fallback" } {
  const parts = ref.split("/");
  const leaf = parts[parts.length - 1];
  if (leaf === undefined || parts.length < 3) return { status: "fallback" };
  const parentStatus = walkExistingNonSymlinkParents(common, parts.slice(0, -1));
  if (parentStatus !== "present") return { status: parentStatus };
  const full = subPath(common, ref);
  if (isAbsent(full)) return { status: "missing" };
  const raw = readRegularNoFollow(full, oidLen + 1);
  if (raw === undefined || raw.length !== oidLen + 1 || raw[oidLen] !== 10)
    return { status: "fallback" };
  let allZero = true;
  for (let i = 0; i < oidLen; i++) {
    const b = raw[i] ?? 0;
    const isDigit = b >= 0x30 && b <= 0x39;
    const isLowerHex = b >= 0x61 && b <= 0x66;
    if (!isDigit && !isLowerHex) return { status: "fallback" };
    if (b !== 0x30) allZero = false;
  }
  if (allZero) return { status: "fallback" };
  return { status: "oid", oid: raw.subarray(0, oidLen).toString("latin1") };
}

function readPackedRefOid(common: string, ref: string, oidLen: 40 | 64): string | undefined {
  const raw = readRegularNoFollow(subPath(common, "packed-refs"), maxPackedRefsBytes);
  if (raw === undefined || raw.includes(0)) return undefined;
  let text: string;
  try {
    text = utf8.decode(raw);
    if (!Buffer.from(text, "utf8").equals(raw)) return undefined;
  } catch {
    return undefined;
  }
  if (text.length === 0 || !text.endsWith("\n") || text.includes("\r")) return undefined;
  const lines = text.slice(0, -1).split("\n");
  let sorted = false;
  let start = 0;
  const firstLine = lines[0];
  if (firstLine !== undefined && firstLine.startsWith("#")) {
    const headerPrefix = "# pack-refs with: ";
    if (!firstLine.startsWith(headerPrefix)) return undefined;
    const traits = firstLine.slice(headerPrefix.length).split(" ");
    sorted = traits.includes("sorted");
    start = 1;
  }
  let found: string | undefined;
  let prevRefBuf: Buffer | undefined;
  let allowPeeled = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line === "" || line.startsWith("#")) return undefined;
    if (line.startsWith("^")) {
      if (!allowPeeled) return undefined;
      const peeled = line.slice(1);
      if (peeled.length !== oidLen || !oidPattern.test(peeled)) return undefined;
      allowPeeled = false;
      continue;
    }
    const space = line.indexOf(" ");
    if (space !== oidLen) return undefined;
    const oid = line.slice(0, space);
    if (!oidPattern.test(oid) || oid.length !== oidLen || /^0+$/u.test(oid)) return undefined;
    const name = line.slice(space + 1);
    if (name.length === 0) return undefined;
    if (sorted) {
      const nameBuf = Buffer.from(name, "utf8");
      if (prevRefBuf !== undefined && Buffer.compare(prevRefBuf, nameBuf) >= 0) return undefined;
      prevRefBuf = nameBuf;
    }
    allowPeeled = true;
    if (name === ref) {
      if (found !== undefined) return undefined;
      found = oid;
    }
  }
  return found;
}

// Parse exact binary `git cat-file --batch` output for `<commitOid>\n<commitOid>^{tree}\n`.
// Declare "absent" only when the commit object and its root tree object are both read
// cleanly and the verified root tree contains no `.swarmready` entry.
function parseBatchCommitAndRootTree(
  batchRaw: Buffer,
  commitOid: string,
  oidLen: 40 | 64,
): "absent" | "present" | "fallback" {
  const nl1 = batchRaw.indexOf(0x0a);
  if (nl1 <= 0) return "fallback";
  const header1 = batchRaw.subarray(0, nl1).toString("latin1");
  const prefix1 = commitOid + " commit ";
  if (!header1.startsWith(prefix1)) return "fallback";
  const size1Text = header1.slice(prefix1.length);
  if (!/^\d+$/u.test(size1Text)) return "fallback";
  const size1 = Number(size1Text);
  if (!Number.isSafeInteger(size1) || size1 <= 0) return "fallback";
  const body1Start = nl1 + 1;
  const body1End = body1Start + size1;
  if (body1End >= batchRaw.length || batchRaw[body1End] !== 0x0a) return "fallback";

  const commitTreeNl = batchRaw.indexOf(0x0a, body1Start);
  if (commitTreeNl < 0 || commitTreeNl > body1End) return "fallback";
  const firstCommitLine = batchRaw.subarray(body1Start, commitTreeNl).toString("latin1");
  if (!firstCommitLine.startsWith("tree ")) return "fallback";
  const treeOid = firstCommitLine.slice("tree ".length);
  if (treeOid.length !== oidLen || !oidPattern.test(treeOid)) return "fallback";

  const rec2Start = body1End + 1;
  const nl2 = batchRaw.indexOf(0x0a, rec2Start);
  if (nl2 <= rec2Start) return "fallback";
  const header2 = batchRaw.subarray(rec2Start, nl2).toString("latin1");
  const prefix2 = treeOid + " tree ";
  if (!header2.startsWith(prefix2)) return "fallback";
  const size2Text = header2.slice(prefix2.length);
  if (!/^\d+$/u.test(size2Text)) return "fallback";
  const size2 = Number(size2Text);
  if (!Number.isSafeInteger(size2)) return "fallback";
  const body2Start = nl2 + 1;
  const body2End = body2Start + size2;
  if (body2End + 1 !== batchRaw.length || batchRaw[body2End] !== 0x0a) return "fallback";

  const hashBytes = oidLen / 2;
  let pos = body2Start;
  while (pos < body2End) {
    const sp = batchRaw.indexOf(0x20, pos);
    if (sp <= pos || sp >= body2End) return "fallback";
    const modeLen = sp - pos;
    if (modeLen < 5 || modeLen > 6) return "fallback";
    for (let i = pos; i < sp; i++) {
      const b = batchRaw[i] ?? 0;
      if (b < 0x30 || b > 0x37) return "fallback";
    }
    const nul = batchRaw.indexOf(0x00, sp + 1);
    if (nul <= sp + 1 || nul + 1 + hashBytes > body2End) return "fallback";
    if (batchRaw.subarray(sp + 1, nul).equals(swarmreadyTreeName)) return "present";
    pos = nul + 1 + hashBytes;
  }
  return pos === body2End ? "absent" : "fallback";
}

function readFastRefTarget(
  common: string,
  selection: FastConfigSelection,
  defaultBranch: string | undefined,
):
  | { readonly branch: string; readonly ref: string; readonly commitOid: string | undefined }
  | undefined {
  const { remote, oidLen } = selection;
  const prefix = remote === null ? "refs/heads/" : "refs/remotes/" + remote + "/";
  let branch = defaultBranch;
  if (branch === undefined) {
    if (remote === null || remote.includes("/") || !isSimpleRefSegment(remote)) return undefined;
    const headRef = prefix + "HEAD";
    const headParts = headRef.split("/");
    if (walkExistingNonSymlinkParents(common, headParts.slice(0, -1)) !== "present")
      return undefined;
    const rawHead = readRegularNoFollow(subPath(common, headRef), maxSimpleRefBytes);
    if (rawHead === undefined || rawHead.includes(0)) return undefined;
    let headLine: string;
    try {
      headLine = utf8.decode(rawHead);
    } catch {
      return undefined;
    }
    if (!headLine.endsWith("\n")) return undefined;
    headLine = headLine.slice(0, -1);
    const expectedPrefix = "ref: " + prefix;
    if (!headLine.startsWith(expectedPrefix)) return undefined;
    branch = headLine.slice(expectedPrefix.length);
    if (branch === "HEAD" || !validRepoBranchName(branch) || !isSimpleRefSegment(branch))
      return undefined;
  } else {
    if (
      (remote !== null && (remote.includes("/") || !isSimpleRefSegment(remote))) ||
      !isSimpleRefSegment(branch)
    )
      return undefined;
  }
  const ref = prefix + branch;
  const loose = readLooseDirectOid(common, ref, oidLen);
  if (loose.status === "oid") return { branch, ref, commitOid: loose.oid };
  if (loose.status === "missing") {
    const packed = readPackedRefOid(common, ref, oidLen);
    if (packed !== undefined) return { branch, ref, commitOid: packed };
  }
  if (defaultBranch === undefined) return undefined;
  return { branch, ref, commitOid: undefined };
}

export type GitInputInspection = (
  cwd: string,
  args: string[],
  input: string | Buffer,
) => Promise<Buffer>;

type RepoConfigSource = Pick<Options, "repo" | "defaultBranch" | "trustedRemotes"> & {
  git: GitInspection;
  common?: string | undefined;
  gitInput?: GitInputInspection | undefined;
};
export async function readRepoWorktreeConfig({
  repo,
  defaultBranch,
  trustedRemotes,
  git,
  common,
  gitInput,
}: RepoConfigSource): Promise<RepoWorktreeConfigResult> {
  if (defaultBranch !== undefined && !validRepoBranchName(defaultBranch))
    return { status: "unresolved", detail: "invalid --default-branch" };
  let ref: string | undefined;
  let selectedRemote: string | undefined;
  let shortSha: string | undefined;
  let failure = "could not read configured remotes";
  try {
    const fastSelection =
      common === undefined ? undefined : readSimpleRemoteSelection(common, trustedRemotes);
    const fastTarget =
      fastSelection === undefined || common === undefined
        ? undefined
        : readFastRefTarget(common, fastSelection, defaultBranch);
    let remote: string | null | undefined;
    let branch: string | undefined;
    let commitOid: string | undefined;
    let skipDirectDirProbe = false;

    // Fast path: when <common>/config has no [include]/worktreeConfig/promisor
    // and the ref resolves to a loose/packed OID, coalesce commit verification
    // and root-tree inspection into a single `cat-file --batch` call. Declare
    // `absent` only after verifying both the commit and its full root tree.
    if (
      fastSelection !== undefined &&
      fastTarget !== undefined &&
      fastTarget.commitOid !== undefined &&
      gitInput !== undefined
    ) {
      let batchRaw: Buffer | undefined;
      try {
        batchRaw = await gitInput(
          repo,
          ["-c", "core.commitGraph=false", "cat-file", "--batch"],
          fastTarget.commitOid + "\n" + fastTarget.commitOid + "^{tree}\n",
        );
      } catch (error) {
        if (error instanceof InspectionTimeoutError || error instanceof StalledWitnessError)
          throw error;
        // Fall back to the exact Git sequence on any unexpected batch failure.
      }
      if (batchRaw !== undefined) {
        const treeProbe = parseBatchCommitAndRootTree(
          batchRaw,
          fastTarget.commitOid,
          fastSelection.oidLen,
        );
        if (treeProbe === "absent" || treeProbe === "present") {
          remote = fastSelection.remote;
          selectedRemote = remote ?? undefined;
          branch = fastTarget.branch;
          ref = fastTarget.ref;
          commitOid = fastTarget.commitOid;
          shortSha = commitOid.slice(0, 12);
          if (treeProbe === "absent") {
            return {
              status: "absent",
              commitOid,
              shortSha,
              ref,
              branch,
              remote: selectedRemote,
            };
          }
          // .swarmready exists in the verified root tree: continue into exact treeEntry/cat-file validation.
          skipDirectDirProbe = true;
        }
      }
    }

    if (!skipDirectDirProbe) {
      if (fastSelection !== undefined && fastTarget !== undefined) {
        remote = fastSelection.remote;
        selectedRemote = remote ?? undefined;
        branch = fastTarget.branch;
        ref = fastTarget.ref;
      } else {
        remote = selectRemote(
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
        branch = defaultBranch;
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
      }
      failure = "could not resolve ref";
      const source = { ref, branch, remote: remote ?? undefined };
      const fields = await exactRef(git, repo, ref);
      if (fields === undefined) return { status: "missing-ref", ...source };
      const [, type, resolvedOid, symref] = fields;
      if (resolvedOid !== undefined && oidPattern.test(resolvedOid))
        shortSha = resolvedOid.slice(0, 12);
      if (symref !== "" || type !== "commit" || resolvedOid === undefined || shortSha === undefined)
        throw new RepoConfigError("ref must point directly to a commit");
      commitOid = resolvedOid;
    }

    const absent: Extract<RepoWorktreeConfigResult, { status: "absent" }> = {
      status: "absent",
      commitOid: commitOid as string,
      shortSha: shortSha as string,
      ref: ref as string,
      branch: branch as string,
      remote: selectedRemote,
    };
    failure = "could not inspect .swarmready";
    const dir = await treeEntry(git, repo, absent.commitOid, ".swarmready");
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
      commitOid: absent.commitOid,
      shortSha: absent.shortSha,
      ref: absent.ref,
      branch: absent.branch,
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
