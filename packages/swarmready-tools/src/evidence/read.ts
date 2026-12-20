import { ToolError } from "../shared/index.ts";
import { findImports } from "./import-index.ts";
import type { Hooks } from "./ingest.ts";
import { bindRepo, checkDir, refuse, repoDir, type Binding } from "./layout.ts";
import { usage } from "./links.ts";
import { extract, manifest, payload, safe, SHA, verify } from "./payload.ts";
import { checkout, link, pin, unpin, retention, type Context } from "./protection.ts";
import { HEAD, select } from "./query.ts";
import { InvalidManifest } from "./records.ts";
import { RUN_ID } from "./reservation.ts";
import { size } from "./size.ts";
import type { EvidenceRef, RefResult, RefFilter, RepoEvidenceStore, StoreConfig } from "./types.ts";
import { verifyRun } from "./verify-run.ts";

export async function boundary<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof ToolError && e.code.startsWith("EVIDENCE_")) throw e;
    const code =
      e instanceof ToolError && e.code === "SQLITE_UNAVAILABLE"
        ? "EVIDENCE_UNSUPPORTED_FILESYSTEM"
        : "EVIDENCE_IO";
    return refuse(
      code,
      e instanceof Error ? e.message : "Cannot read evidence.",
      "Check the store permissions and run swarmready evidence reconcile --apply.",
    );
  }
}
function context(root: string, config: StoreConfig, binding: Binding, readOnly = false): Context {
  checkDir(root);
  return { ...binding, root, config, base: repoDir(root, binding.repo, readOnly) };
}
function invalidRun(e: unknown) {
  if (e instanceof InvalidManifest || (e instanceof ToolError && e.code === "EVIDENCE_INVALID_RUN"))
    return "invalid";
  if (e instanceof ToolError && e.code === "EVIDENCE_RUN_NOT_FOUND") return "run-not-found";
  throw e;
}
export function findRefs(
  root: string,
  config: StoreConfig,
  f: RefFilter,
  expected?: string,
  readOnly = false,
): EvidenceRef[] {
  const binding = bindRepo({ worktree: f.worktree }, config);
  const { repo, worktree } = binding;
  if (
    worktree === null ||
    (expected !== undefined && repo !== expected) ||
    !safe(f.path) ||
    (f.sha256 !== undefined && !SHA.test(f.sha256))
  )
    usage(
      "Invalid evidence lookup.",
      "Pass a checkout for this repository, a worktree-relative path and optional SHA-256.",
    );
  const { base } = context(root, config, binding, readOnly);
  const refs: EvidenceRef[] = [];
  for (const { runId } of select(
    base,
    f.headSha === undefined ? { worktree } : { commit: f.headSha },
  )) {
    let m;
    try {
      m = manifest(base, repo, runId);
    } catch (e) {
      invalidRun(e);
      continue;
    }
    if (f.headSha === undefined ? m.source.worktree !== worktree : m.source.headSha !== f.headSha)
      continue;
    for (const { path, sourcePath, sha256 } of m.files)
      if (sourcePath === f.path && (f.sha256 === undefined || f.sha256 === sha256))
        refs.push({
          version: 1,
          repo,
          runId,
          path,
          sha256,
          ...(m.source.headSha !== null ? { headSha: m.source.headSha } : {}),
        });
  }
  return refs;
}
function verifyRef(ctx: Context, ref: EvidenceRef): RefResult {
  if (
    (ref as { version?: number } | null)?.version !== 1 ||
    typeof ref.repo !== "string" ||
    typeof ref.runId !== "string" ||
    typeof ref.sha256 !== "string" ||
    !RUN_ID.test(ref.runId) ||
    !safe(ref.path) ||
    !SHA.test(ref.sha256) ||
    (ref.headSha !== undefined && (typeof ref.headSha !== "string" || !HEAD.test(ref.headSha)))
  )
    return { ok: false, ref, reason: "invalid" };
  if (ref.repo !== ctx.repo) return { ok: false, ref, reason: "repo-mismatch" };
  let m, bytes;
  try {
    m = manifest(ctx.base, ctx.repo, ref.runId);
    if (ref.headSha !== undefined && ref.headSha !== m.source.headSha)
      return { ok: false, ref, reason: "head-mismatch" };
    const file = m.files.find((f) => f.path === ref.path);
    if (!file) return { ok: false, ref, reason: "path-not-found" };
    const issue = payload(ctx.base, m.runId, file);
    if (file.sha256 !== ref.sha256 || issue === "digest")
      return { ok: false, ref, reason: "digest" };
    if (issue) return { ok: false, ref, reason: "invalid" };
    bytes = file.bytes;
  } catch (e) {
    return { ok: false, ref, reason: invalidRun(e) };
  }
  return { ok: true, ref, bytes, retention: retention(ctx, m) };
}
export function reader(
  root: string,
  config: StoreConfig,
  binding: Binding,
  hooks: Hooks,
  readOnly = false,
): Omit<
  RepoEvidenceStore,
  "prune" | "reconcile" | "repo" | "withDurableRun" | "putFiles" | "import"
> {
  const run = <T>(work: (ctx: Context) => T | Promise<T>) =>
    boundary(() => work(context(root, config, binding, readOnly)));
  function branch(value: string) {
    if (value !== "HEAD") return value;
    return (
      checkout(binding.worktree ?? ".").branch ?? usage("Detached HEAD.", "Specify a branch name.")
    );
  }
  return {
    query: (f) =>
      run(({ base }) => {
        const limit = f.limit ?? 50;
        if (!Number.isInteger(limit) || limit < 1 || limit > 500)
          usage("Invalid page size.", "Pass a limit from 1 to 500.");
        const all = select(
          base,
          f.branch === undefined ? f : { ...f, branch: branch(f.branch) },
          hooks.onPointer,
        );
        return {
          runs: all.slice(0, limit),
          nextCursor: all.length > limit ? (all[limit - 1]?.runId ?? null) : null,
        };
      }),
    verifyRun: (id, options) => run((ctx) => verifyRun(ctx, id, options)),
    verify: (id) => run(({ base, repo }) => verify(base, manifest(base, repo, id))),
    extract: (id, dest) =>
      run(({ base, repo }) =>
        extract(root, base, manifest(base, repo, id), dest, hooks.onExtractChunk),
      ),
    linkChangeRequest: (o) =>
      run((ctx) => link(ctx, o.branch === undefined ? o : { ...o, branch: branch(o.branch) })),
    pin: (o) => run((ctx) => pin(ctx, o)),
    unpin: (id, o) => run((ctx) => unpin(ctx, id, o?.idempotencyKey)),
    size: (o) => run((ctx) => size(ctx, o)),
    findRefs: (f) => boundary(() => findRefs(root, config, f, binding.repo, readOnly)),
    verifyRef: (ref) => run((ctx) => verifyRef(ctx, ref)),
    findImports: (digests) => run(({ base }) => findImports(base, digests)),
  };
}
