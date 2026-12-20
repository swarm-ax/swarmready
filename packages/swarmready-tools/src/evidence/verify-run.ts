import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { computeSetDigest, isSafeSetPath, safeText } from "../shared/evidence-set.ts";
import { isTimestamp, ToolError } from "../shared/index.ts";
import { readImport } from "./import-index.ts";
import { guard } from "./ingest.ts";
import { changeRequestId } from "./links.ts";
import { stored, validateManifest, SHA } from "./payload.ts";
import { retention, type Context } from "./protection.ts";
import { indexes } from "./publication.ts";
import { directory, readPointer } from "./query.ts";
import { InvalidManifest, manifestFor, record } from "./records.ts";
import { RUN_ID } from "./reservation.ts";
import type {
  EvidenceManifestV2,
  RunVerificationIssueReason,
  RunSummary,
  RunVerificationResult,
  VerifyRunOptions,
} from "./types.ts";

class Failure extends Error {
  readonly reason: RunVerificationIssueReason;
  readonly path: string;
  constructor(reason: RunVerificationIssueReason, path = "") {
    super(reason);
    this.reason = reason;
    this.path = isSafeSetPath(path) ? path : "";
  }
}
function fail(reason: RunVerificationIssueReason, path = ""): never {
  throw new Failure(reason, path);
}

function scan(root: string, paths: Set<string>, limit: number, poll: () => void) {
  const pending = [""];
  let count = 0;
  while (pending.length) {
    poll();
    const prefix = pending.pop() ?? "";
    const dir = join(root, prefix);
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const handle = opendirSync(process.platform === "linux" ? "/proc/self/fd/" + fd : dir);
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          poll();
          if (++count > limit) fail("limit-exceeded");
          const path = prefix + entry.name;
          if (!isSafeSetPath(path)) fail("invalid");
          if (entry.isDirectory()) pending.push(path + "/");
          else if (!entry.isFile()) fail("invalid", path);
          else if (!paths.has(path)) fail("extra-file", path);
        }
      } finally {
        handle.closeSync();
      }
    } finally {
      closeSync(fd);
    }
  }
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}
function payloads(
  ctx: Context,
  m: EvidenceManifestV2,
  screen: boolean,
  maxBytes: number,
  poll: () => void,
) {
  const buf = Buffer.alloc(65536);
  let remaining = maxBytes;
  function check(
    path: string | undefined,
    file: EvidenceManifestV2["files"][number],
    original?: BigIntStats,
  ) {
    poll();
    if (path === undefined) fail("missing", file.path);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) fail("missing", file.path);
    if (!stat.isFile()) fail("invalid", file.path);
    if ((stat.mode & 0o777n) !== 0o400n) fail("mode", file.path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || !same(stat, before)) fail("invalid", file.path);
      if ((before.mode & 0o777n) !== 0o400n) fail("mode", file.path);
      if (before.size !== BigInt(file.bytes)) fail("digest", file.path);
      if (original && same(original, before)) return before;
      if (file.bytes > remaining) fail("limit-exceeded");
      const inspector =
        screen && !original
          ? guard(ctx.config.policy, file.path, file.sourcePath ?? undefined)
          : undefined;
      const hash = createHash("sha256");
      let total = 0;
      for (;;) {
        poll();
        const count = readSync(fd, buf, 0, buf.length, null);
        if (!count) break;
        remaining -= count;
        if (remaining < 0) fail("limit-exceeded");
        total += count;
        if (total > file.bytes) fail("digest", file.path);
        const chunk = buf.subarray(0, count);
        hash.update(chunk);
        inspector?.update(chunk);
      }
      inspector?.finish();
      const after = fstatSync(fd, { bigint: true });
      if ((after.mode & 0o777n) !== 0o400n) fail("mode", file.path);
      if (total !== file.bytes || !same(before, after) || hash.digest("hex") !== file.sha256)
        fail("digest", file.path);
      return before;
    } catch (e) {
      if (e instanceof ToolError && e.code === "EVIDENCE_RESTRICTED")
        fail("sensitivity", file.path);
      throw e;
    } finally {
      closeSync(fd);
    }
  }
  for (const f of m.files) {
    poll();
    const original = check(stored(ctx.base, m.runId, f), f);
    if (m.dedupMode === "hardlink" && f.bytes > 0) {
      const shard = directory(ctx.base, "blobs", "sha256", f.sha256.slice(0, 2));
      check(shard === undefined ? undefined : join(shard, f.sha256), f, original);
    }
  }
}

function links(ctx: Context, m: EvidenceManifestV2, o: VerifyRunOptions, poll: () => void) {
  const { base } = ctx;
  const name = m.runId + ".json";
  function validate(p: RunSummary, path: string) {
    if (
      p.createdAt !== m.createdAt ||
      p.producer !== m.producer ||
      p.logicalBytes !== m.summary.logicalBytes ||
      p.fileCount !== m.summary.fileCount ||
      p.agentRunId !== m.actor.agentRunId
    )
      fail("link-invalid", path);
  }
  function pointer(kind: string, key: string) {
    poll();
    const dir = directory(base, "links", kind, key);
    const path = join("links", kind, key, name);
    const p = dir === undefined ? undefined : readPointer(join(dir, name), m.runId);
    if (!p) fail("link-missing", path);
    validate(p, path);
    if (kind === "worktree") {
      const meta = record(join(base, "links", kind, key, ".worktree.json"));
      if (!meta) fail("link-missing");
      if (
        meta.path !== m.source.worktree ||
        !(meta.goneObservedAt === null || isTimestamp(meta.goneObservedAt))
      )
        fail("link-invalid");
    }
  }
  if (o.checkLinks !== false) {
    for (const [kind, key] of indexes(m, true)) pointer(kind, key);
    if (m.import) {
      const data = readImport(base, m.import.sourceDigest);
      if (!data) fail("link-missing");
      if (
        data.runId !== m.runId ||
        data.createdAt !== m.createdAt ||
        data.importedAt !== m.import.importedAt ||
        data.prunedAt !== undefined
      )
        fail("link-invalid");
    }
  }
  const initial = m.source.initialChangeRequest;
  const linked = new Set<string>();
  let walked = 0;
  const live = retention(ctx, m, {
    visit() {
      poll();
      if (++walked > (o.maxEntries ?? 10000)) fail("limit-exceeded");
    },
    check(cr, p) {
      poll();
      if (o.checkLinks !== false || o.requireChangeRequestLink === true)
        validate(p, join("links/change-request", cr, name));
      linked.add(cr);
    },
  });
  if (
    (o.checkLinks !== false && initial !== null && !linked.has(initial)) ||
    (o.requireChangeRequestLink === true && !linked.size)
  )
    fail("link-missing", "links/change-request");
  return live;
}

export function verifyRun(
  ctx: Context,
  runId: string,
  o: VerifyRunOptions = {},
): RunVerificationResult {
  const { base, repo } = ctx;

  const maxBytes = o.maxBytes ?? 256 * 1024 * 1024,
    maxEntries = o.maxEntries ?? 10000;
  const poll = () => {
    o.pollDeadline?.();
    if (o.signal?.aborted === true) fail("aborted");
  };
  let stage: RunVerificationIssueReason = "invalid-manifest";
  try {
    poll();
    if (typeof runId !== "string" || !RUN_ID.test(runId)) fail("invalid-manifest");
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) ||
      maxEntries < 1
    )
      fail("limit-exceeded");
    const dir = directory(base, "runs", runId);
    if (dir === undefined) fail("run-not-found");
    const path = join(dir, "manifest.json");
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) fail("run-not-found");
    if (!stat.isFile() || (stat.mode & 0o777n) !== 0o400n) fail("invalid-manifest");
    const m = manifestFor(base, runId);
    const after = lstatSync(path, { bigint: true });
    if (!m || !same(stat, after) || stat.ctimeNs !== after.ctimeNs || stat.mode !== after.mode)
      fail("invalid-manifest");
    if (m.repo !== repo) fail("repo-mismatch");
    if (m.files.length > maxEntries) fail("limit-exceeded");
    validateManifest(m, repo, runId);
    if (Array.isArray(m.actor) || Array.isArray(m.source) || !Object.is(m.class, "durable"))
      fail("invalid-manifest");
    if (m.summary.logicalBytes > maxBytes) fail("limit-exceeded");
    const { branch, initialChangeRequest: cr, headSha } = m.source;
    if (
      (branch !== null && typeof branch !== "string") ||
      (headSha !== null && typeof headSha !== "string") ||
      (m.actor.agentRunId !== undefined && typeof m.actor.agentRunId !== "string") ||
      (cr !== null && (typeof cr !== "string" || changeRequestId({ changeRequest: cr }) !== cr)) ||
      (m.import !== undefined &&
        (Object.is(m.import, null) ||
          typeof m.import.sourceDigest !== "string" ||
          !SHA.test(m.import.sourceDigest) ||
          !isTimestamp(m.import.importedAt)))
    )
      fail("invalid-manifest");
    const override = m.sensitivityOverride;
    if (
      Object.is(override, null) ||
      Object.is(override, undefined) ||
      typeof override.approved !== "boolean" ||
      (override.reason !== null && typeof override.reason !== "string")
    )
      fail("invalid-manifest");
    const setDigest = computeSetDigest(
      m.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
    );
    if (setDigest === undefined) fail("invalid-manifest");
    if (override.approved) {
      if (
        m.files.length !== 1 ||
        override.reason === null ||
        override.reason.trim() === "" ||
        !safeText(override.reason)
      )
        fail("invalid-manifest");
      if (o.allowSensitivityOverride !== true) fail("sensitivity-override", m.files[0]?.path);
    }
    for (const f of m.files) {
      poll();
      if (!Object.is(f.kind, "file") && !Object.is(f.kind, "link")) fail("invalid-manifest");
      if (f.kind === "link" && (!safeText(f.target) || Buffer.byteLength(f.target) > 4096))
        fail("link-invalid", f.path);
    }
    const sourceSetDigest =
      computeSetDigest(
        m.files.map((f) => ({ path: f.sourcePath ?? "", bytes: f.bytes, sha256: f.sha256 })),
      ) ?? null;
    stage = "invalid";
    if (o.checkExtraFiles !== false)
      scan(join(dir, "files"), new Set(m.files.map((f) => f.path)), maxEntries, poll);
    payloads(ctx, m, o.checkSensitivity !== false && !override.approved, maxBytes, poll);
    stage = "link-invalid";
    const live = links(ctx, m, o, poll);
    poll();
    return {
      ok: true,
      version: 1,
      repo,
      runId,
      producer: m.producer,
      source: { worktree: m.source.worktree, branch, initialChangeRequest: cr, headSha },
      summary: { fileCount: m.summary.fileCount, logicalBytes: m.summary.logicalBytes },
      setDigest,
      sourceSetDigest,
      members: m.files.map((f) => ({
        path: f.path,
        sourcePath: f.sourcePath,
        bytes: f.bytes,
        sha256: f.sha256,
        kind: f.kind,
        target: f.kind === "link" ? f.target : undefined,
      })),
      retention: live,
      linksVerified: o.checkLinks !== false,
      sensitivityVerified: o.checkSensitivity !== false,
      sensitivityOverrideApproved: override.approved,
    };
  } catch (e) {
    if (
      e instanceof ToolError &&
      !(e instanceof InvalidManifest) &&
      e.code === "EVIDENCE_IO" &&
      stage !== "link-invalid"
    )
      throw e;
    if (
      !(e instanceof Failure || e instanceof ToolError) &&
      !["ENOENT", "ELOOP", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")
    )
      throw e;
    const issue = e instanceof Failure ? e : new Failure(stage);
    return {
      ok: false,
      version: 1,
      repo,
      runId,
      issues: [{ path: issue.path, reason: issue.reason }],
    };
  }
}
