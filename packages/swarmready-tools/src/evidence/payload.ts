import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { ToolError, isTimestamp } from "../shared/index.ts";
import { PRODUCER, quantity } from "./accounting.ts";
import { refuse } from "./layout.ts";
import { directory, HEAD, requireRun } from "./query.ts";
import { manifestFor } from "./records.ts";
import type { EvidenceManifestV2, VerifyResult } from "./types.ts";

type Entry = EvidenceManifestV2["files"][number];
type Issue = VerifyResult["issues"][number]["reason"];
export const SHA = /^[a-f0-9]{64}$/u;
export function safe(path: string): boolean {
  return (
    typeof path === "string" &&
    !path.includes("\0") &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}
function invalid(path: string): never {
  refuse(
    "EVIDENCE_INVALID_RUN",
    "Invalid stored evidence at " + path + ".",
    "Restore a verified copy or capture a new run.",
  );
}
export function manifest(base: string, repo: string, id: string): EvidenceManifestV2 {
  requireRun(base, id);
  const m = manifestFor(base, id);
  if (!m)
    refuse(
      "EVIDENCE_RUN_NOT_FOUND",
      "Run disappeared during lookup.",
      "Retry swarmready evidence list.",
    );
  return validateManifest(m, repo, id);
}
export function validateManifest(
  m: EvidenceManifestV2,
  repo: string,
  id: string,
): EvidenceManifestV2 {
  const paths = new Set<string>();
  if (
    m.repo !== repo ||
    !PRODUCER.test(m.producer) ||
    !isTimestamp(m.createdAt) ||
    String(m.class) !== "durable" ||
    typeof m.actor !== "object" ||
    Object.is(m.actor, null) ||
    typeof m.source !== "object" ||
    Object.is(m.source, null) ||
    (m.source.headSha !== null && !HEAD.test(m.source.headSha)) ||
    (m.source.worktree !== null && typeof m.source.worktree !== "string") ||
    !["hardlink", "copy-fallback"].includes(m.dedupMode) ||
    (m as Partial<EvidenceManifestV2>).summary?.fileCount !== m.files.length
  )
    invalid(id);
  let total = 0;
  for (const f of m.files) {
    if (
      typeof f !== "object" ||
      Object.is(f, null) ||
      !safe(f.path) ||
      paths.has(f.path) ||
      (f.kind !== "file" && (String(f.kind) !== "link" || typeof f.target !== "string")) ||
      !quantity(f.bytes) ||
      typeof f.sha256 !== "string" ||
      !SHA.test(f.sha256) ||
      (f.sourcePath !== null && typeof f.sourcePath !== "string")
    )
      invalid(id);
    paths.add(f.path);
    total += f.bytes;
  }
  if (m.summary.logicalBytes !== total) invalid(id);
  return m;
}

function check(
  path: string,
  file: Entry,
  seen: Map<string, string>,
  output?: number,
  onChunk?: () => void,
): Issue | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "missing";
  if (!stat.isFile()) return "invalid";
  if ((stat.mode & 0o777n) !== 0o400n) return "mode";
  if (stat.size !== BigInt(file.bytes)) return "digest";
  const key = String(stat.dev) + "/" + String(stat.ino);
  let digest = seen.get(key);
  if (digest === undefined || output !== undefined) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.dev !== stat.dev || info.ino !== stat.ino) return "invalid";
      const hash = createHash("sha256");
      const buf = Buffer.alloc(65536);
      for (;;) {
        const count = readSync(fd, buf, 0, buf.length, null);
        if (count === 0) break;
        const bytes = buf.subarray(0, count);
        hash.update(bytes);
        if (output !== undefined) destination(() => writeFileSync(output, bytes), "output file");
        onChunk?.();
      }
      digest = hash.digest("hex");
      seen.set(key, digest);
    } finally {
      closeSync(fd);
    }
  }
  return digest === file.sha256 ? undefined : "digest";
}

export function stored(base: string, id: string, file: Entry): string | undefined {
  const parts = file.path.split("/");
  const name = parts.pop() ?? "";
  const parent = directory(base, "runs", id, "files", ...parts);
  return parent !== undefined ? join(parent, name) : undefined;
}
export function payload(
  base: string,
  id: string,
  file: Entry,
  seen = new Map<string, string>(),
): Issue | undefined {
  const path = stored(base, id, file);
  return path !== undefined ? check(path, file, seen) : "missing";
}
export function verify(base: string, m: EvidenceManifestV2): VerifyResult {
  const seen = new Map<string, string>();
  const issues: VerifyResult["issues"] = [];
  for (const file of m.files) {
    let reason = payload(base, m.runId, file, seen);
    if (!reason && file.bytes > 0 && m.dedupMode === "hardlink") {
      const shard = directory(base, "blobs", "sha256", file.sha256.slice(0, 2));
      reason = shard !== undefined ? check(join(shard, file.sha256), file, seen) : "missing";
    }
    if (reason) issues.push({ path: file.path, reason });
  }
  return { runId: m.runId, valid: issues.length === 0, checkedFiles: m.files.length, issues };
}

function unsafe(path: string): never {
  refuse(
    "EVIDENCE_INVALID_INPUT",
    "Unsafe extraction target " + path + ".",
    "Use a fresh directory outside the store without symlinks.",
  );
}
function prepare(root: string, path: string) {
  const store = lstatSync(root, { bigint: true });
  let current = "/";
  for (const part of path.split("/").slice(1)) {
    current = join(current, part);
    if (current === root) unsafe(current);
    if (!lstatSync(current, { throwIfNoEntry: false })) mkdirSync(current, { mode: 0o700 });
    const info = lstatSync(current, { bigint: true });
    if (!info.isDirectory() || (info.dev === store.dev && info.ino === store.ino)) unsafe(current);
  }
}
export function extract(
  root: string,
  base: string,
  m: EvidenceManifestV2,
  dest: string,
  onChunk?: () => void,
): void {
  if (!dest || dest.split("/").includes("..")) unsafe(dest);
  const requested = resolve(dest);
  const dir = destination(() => {
    let ancestor = dirname(requested);
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
    const resolved = join(realpathSync(ancestor), requested.slice(ancestor.length));
    prepare(root, dirname(resolved));
    if (lstatSync(resolved, { throwIfNoEntry: false })) unsafe(resolved);
    return resolved;
  }, dest);
  const stage = destination(() => mkdtempSync(join(dirname(dir), ".extract-")), dest);
  try {
    for (const f of m.files) {
      const path = stored(base, m.runId, f);
      if (path === undefined) invalid(f.path);
      const target = join(stage, f.path);
      const fd = destination(() => {
        prepare(root, dirname(target));
        return openSync(target, "wx", 0o600);
      }, dest);
      try {
        if (check(path, f, new Map(), fd, onChunk)) invalid(f.path);
      } finally {
        destination(() => closeSync(fd), dest);
      }
    }
    destination(() => renameSync(stage, dir), dest);
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}
function destination<T>(work: () => T, path: string): T {
  try {
    return work();
  } catch (e) {
    if (e instanceof ToolError) throw e;
    return refuse(
      "EVIDENCE_IO",
      "Cannot write extraction destination " + path + ": " + (e as Error).message,
      "Choose a fresh destination under a writable directory outside the store.",
    );
  }
}
