import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";

import { shellQuote } from "../../shared/output.ts";
import { evidenceProofRetry } from "../evidence-proof-cli.ts";
import type { Gate, Options, Context } from "../gate.ts";
import { ignoredRetry } from "../ignored-policy.ts";
import { closeOnExec } from "../lock-dir.ts";
import { matches } from "../pattern.ts";
import { isDetachedLinked } from "../registrations.ts";

const simpleBranchPattern = /^[A-Za-z0-9._/-]+$/u;
const maxSimpleBranchLength = 255;
const maxConfigBytes = 4 * 1024 * 1024;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec;
const fileReadFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isSimpleBranchName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > maxSimpleBranchLength ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.startsWith(".") ||
    branch.startsWith("refs/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    !simpleBranchPattern.test(branch)
  )
    return false;
  for (const segment of branch.split("/")) {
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

function readRegularNoFollow(path: string, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fileReadFlags);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < 0 || opened.size > maxBytes) return undefined;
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

// Verify <common> uses the standard files ref backend with no [include] directives
// and determine the repository's OID hex length (40 for sha1, 64 for sha256).
function inspectCommonOidLength(common: string): 40 | 64 | undefined {
  if (!common.startsWith("/") || !isNoFollowDir(common)) return undefined;
  if (!isAbsent(subPath(common, "reftable"))) return undefined;
  const raw = readRegularNoFollow(subPath(common, "config"), maxConfigBytes);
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
  let oidLen: 40 | 64 = 40;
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
      if (section === "include" || section === "includeif") return undefined;
      continue;
    }
    if (section !== "core" && section !== "extensions") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) return undefined;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (val.includes('"')) return undefined;
    if (section === "core") {
      if (key === "repositoryformatversion" && val !== "0" && val !== "1") return undefined;
    } else {
      const lower = val.toLowerCase();
      if (key === "objectformat") {
        if (lower === "sha1") oidLen = 40;
        else if (lower === "sha256") oidLen = 64;
        else return undefined;
      } else if (key === "refstorage") {
        if (lower !== "files") return undefined;
      } else if (key === "worktreeconfig" || key === "relativeworktrees") {
        if (lower !== "true" && lower !== "false") return undefined;
      } else {
        return undefined;
      }
    }
  }
  return oidLen;
}

function readExactAt(fd: number, dst: Buffer, position: number): boolean {
  for (let offset = 0; offset < dst.length;) {
    const n = readSync(fd, dst, offset, dst.length - offset, position + offset);
    if (n <= 0) return false;
    offset += n;
  }
  return true;
}

function packIdxContainsOid(idxPath: string, oidBytes: Buffer): boolean {
  const hashLen = oidBytes.length;
  const packPath = idxPath.slice(0, -4) + ".pack";
  try {
    if (!lstatSync(packPath).isFile()) return false;
  } catch {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(idxPath, fileReadFlags);
    const st = fstatSync(fd);
    const headerLen = 8 + 256 * 4;
    if (!st.isFile() || st.size < headerLen + 2 * hashLen) return false;
    const header = Buffer.alloc(headerLen);
    if (!readExactAt(fd, header, 0)) return false;
    // Pack index v2 magic (\xfftOc) and version 2.
    if (header.readUInt32BE(0) !== 0xff744f63 || header.readUInt32BE(4) !== 2) return false;
    const total = header.readUInt32BE(8 + 255 * 4);
    const minSize = headerLen + total * (hashLen + 8) + 2 * hashLen;
    if (total === 0 || st.size < minSize) return false;
    const first = oidBytes[0] ?? 0;
    let lo = first === 0 ? 0 : header.readUInt32BE(8 + (first - 1) * 4);
    let hi = header.readUInt32BE(8 + first * 4);
    if (lo > hi || hi > total) return false;
    const probe = Buffer.alloc(hashLen);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (!readExactAt(fd, probe, headerLen + mid * hashLen)) return false;
      const cmp = probe.compare(oidBytes);
      if (cmp === 0) return true;
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function objectExistsInCommon(common: string, oid: string): boolean {
  const objectsDir = subPath(common, "objects");
  if (!isNoFollowDir(objectsDir)) return false;
  const prefixDir = subPath(objectsDir, oid.slice(0, 2));
  if (isNoFollowDir(prefixDir)) {
    try {
      if (lstatSync(subPath(prefixDir, oid.slice(2))).isFile()) return true;
    } catch {
      // Check pack indexes below.
    }
  }
  const packDir = subPath(objectsDir, "pack");
  if (!isNoFollowDir(packDir)) return false;
  let entries: string[];
  try {
    entries = readdirSync(packDir);
  } catch {
    return false;
  }
  const oidBytes = Buffer.from(oid, "hex");
  for (const name of entries) {
    if (!name.endsWith(".idx")) continue;
    if (packIdxContainsOid(subPath(packDir, name), oidBytes)) return true;
  }
  return false;
}

// Strict allowlist fast-path for validPolicy when common is known and
// <common>/refs/heads/<defaultBranch> is a regular non-symlink loose ref
// pointing to a present object. Any miss, packed ref, symlink, symref,
// reftable, unusual name, or error falls back unconditionally to Git.
function canFastValidatePolicy(
  common: string | undefined,
  defaultBranch: string,
  names: readonly string[],
): boolean {
  if (common === undefined) return false;
  for (const name of names) {
    if (!isSimpleBranchName(name.slice("refs/heads/".length))) return false;
  }
  const oidLen = inspectCommonOidLength(common);
  if (oidLen === undefined) return false;
  const segments = defaultBranch.split("/");
  const leaf = segments[segments.length - 1];
  if (leaf === undefined) return false;
  let cur = common;
  for (const dirSegment of ["refs", "heads", ...segments.slice(0, -1)]) {
    cur = subPath(cur, dirSegment);
    if (!isNoFollowDir(cur)) return false;
  }
  const raw = readRegularNoFollow(subPath(cur, leaf), oidLen + 1);
  if (raw === undefined || raw.length !== oidLen + 1 || raw[oidLen] !== 10) return false;
  let allZero = true;
  for (let i = 0; i < oidLen; i++) {
    const b = raw[i] ?? 0;
    const isDigit = b >= 0x30 && b <= 0x39;
    const isLowerHex = b >= 0x61 && b <= 0x66;
    if (!isDigit && !isLowerHex) return false;
    if (b !== 0x30) allZero = false;
  }
  if (allZero) return false;
  const oid = raw.subarray(0, oidLen).toString("latin1");
  return objectExistsInCommon(common, oid);
}

// Verify the caller-supplied policy once per inventory, independently of checkout count.
export async function validPolicy(
  options: Options,
  git: Context["git"],
  common?: string,
): Promise<boolean> {
  const { repo, defaultBranch, refs, patterns } = options;
  if (
    defaultBranch === undefined ||
    defaultBranch.startsWith("-") ||
    defaultBranch.startsWith("refs/")
  )
    return false;
  const names = [
    "refs/heads/" + defaultBranch,
    ...refs,
    ...patterns.map((pattern) => pattern.replaceAll("*", "x")),
  ];
  for (const name of names) {
    if (!name.startsWith("refs/heads/")) return false;
  }
  if (canFastValidatePolicy(common, defaultBranch, names)) return true;
  try {
    for (const name of names) {
      await git(repo, ["check-ref-format", name]);
    }
    await git(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + defaultBranch]);
    return true;
  } catch {
    return false;
  }
}

// A retry must neither drop protections nor replay malformed input.
export function policyRetry(options: Options): string {
  const { repo, defaultBranch, refs, patterns } = options;
  function argument(value: string | undefined, name: string): string {
    if (defaultBranch !== undefined && value !== undefined) return shellQuote(value);
    return '"${' + name + ":?Set " + name + ' from trusted branch policy}"';
  }
  // Publication flags are validated on their own, so they replay without
  // placeholders. Dropping one would let the retry skip a publication check.
  const remotes: string[] = [];
  for (const [name, url] of Array.from(options.trustedRemotes ?? new Map<string, string>()))
    remotes.push("--trusted-remote " + shellQuote(name + "=" + url));
  return [
    "swarmready worktree inventory --repo-dir",
    shellQuote(repo),
    ...(options.detached === true ? ["--detached"] : []),
    ...(options.detached === true && defaultBranch === undefined
      ? []
      : ["--default-branch", argument(defaultBranch, "DEFAULT_BRANCH")]),
    ...refs.map((ref, i) => "--protected-ref " + argument(ref, "PROTECTED_REF_" + (i + 1))),
    ...patterns.map(
      (pattern, i) => "--protected-pattern " + argument(pattern, "PROTECTED_PATTERN_" + (i + 1)),
    ),
    ...(options.minIdleHours === undefined
      ? []
      : ["--min-idle-hours", String(options.minIdleHours)]),
    ...(options.walkBudgetMs === undefined
      ? []
      : ["--walk-budget-ms", String(options.walkBudgetMs)]),
    ...ignoredRetry(options.ignored),
    ...evidenceProofRetry(options.evidenceProofCli),
    ...(options.remoteReachability === undefined
      ? []
      : ["--remote-reachability", options.remoteReachability]),
    ...(options.branchPublication === undefined
      ? []
      : ["--branch-publication", options.branchPublication]),
    ...remotes,
    ...(options.forge === undefined
      ? []
      : [
          "--github-repo",
          shellQuote(options.forge.repository),
          "--forge-max-age-ms",
          String(options.forge.maxAgeMs),
        ]),
    ...(options.lookupTimeoutMs === undefined
      ? []
      : ["--lookup-timeout-ms", String(options.lookupTimeoutMs)]),
    // Without --ownership the retry stops at the ownership gate. Without the
    // allowlist it would accept the default unreadable daemons.
    ...(options.ownership === undefined ? [] : ["--ownership", shellQuote(options.ownership)]),
    ...(options.processAllowlist === undefined
      ? []
      : [
          "--process-allowlist",
          options.processAllowlist.length ? shellQuote(options.processAllowlist.join(",")) : "none",
        ]),
    "--json",
  ].join(" ");
}

export const gate: Gate = {
  order: 50,
  reasons: ["unverified-policy", "default-branch", "protected-branch"],
  check({ entry, options, gitRepo, retry }) {
    const { defaultBranch, refs, patterns } = options;
    if (
      (options.detached === true || options.allowDetachedWithoutPolicy === true) &&
      isDetachedLinked(entry)
    )
      return undefined;
    if (defaultBranch === undefined)
      return {
        reason: "unverified-policy",
        next: retry,
      };
    if (entry.branch === null) return undefined;
    const ref = "refs/heads/" + entry.branch;
    if (entry.branch === defaultBranch)
      return { reason: "default-branch", next: gitRepo + " log -1 " + shellQuote(ref) + " --" };
    if (refs.includes(ref) || patterns.some((pattern) => matches(pattern, ref)))
      return {
        reason: "protected-branch",
        next: gitRepo + " show-ref --verify " + shellQuote(ref),
      };
    return undefined;
  },
};
