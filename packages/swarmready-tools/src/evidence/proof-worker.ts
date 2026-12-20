import { closeSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { safeText } from "../shared/evidence-set.ts";
import { loadEvidenceConfigResult } from "./config.ts";
import { createEvidenceStore } from "./create.ts";
import { explicitKey } from "./layout.ts";
import { resolveStoreRoot } from "./root.ts";
import type { EvidenceRef, RefFilter, VerifyRunOptions } from "./types.ts";

export const evidenceProofFlag = "--worktree-evidence-proof";

const closeOnExecFlag = 0o2000000;
const shaPattern = /^[a-f0-9]{64}$/u;
const allowedVerifyRunOptionKeys = new Set([
  "checkLinks",
  "checkSensitivity",
  "allowSensitivityOverride",
  "checkExtraFiles",
  "requireChangeRequestLink",
  "maxBytes",
  "maxEntries",
]);
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

function closeInheritedFds(): void {
  const keep = process.env.SWARMREADY_WITNESS_LOCK;
  if (keep !== undefined) delete process.env.SWARMREADY_WITNESS_LOCK;
  if (process.platform !== "linux") return;
  let names: string[];
  try {
    names = readdirSync("/proc/self/fd");
  } catch {
    return;
  }
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 3) continue;
    let flags: string | undefined;
    try {
      flags = /^flags:\s+([0-7]+)$/mu.exec(readFileSync("/proc/self/fdinfo/" + fd, "latin1"))?.[1];
    } catch {
      continue;
    }
    if (flags !== undefined && (Number.parseInt(flags, 8) & closeOnExecFlag) === 0) {
      if (keep !== undefined) {
        try {
          if (readlinkSync("/proc/self/fd/" + fd) === keep) continue;
        } catch {
          // Fall through to close.
        }
      }
      try {
        closeSync(fd);
      } catch {
        // Ignore already-closed descriptor.
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (forbiddenKeys.has(key)) return false;
  }
  return true;
}

function requireSafeString(value: unknown, label: string): string {
  if (typeof value !== "string" || !safeText(value)) throw new SyntaxError("Invalid " + label);
  return value;
}

function parseVerifyRunOptions(raw: unknown): VerifyRunOptions | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new SyntaxError("Invalid verifyRun options");
  let checkLinks: boolean | undefined;
  let checkSensitivity: boolean | undefined;
  let allowSensitivityOverride: boolean | undefined;
  let checkExtraFiles: boolean | undefined;
  let requireChangeRequestLink: boolean | undefined;
  let maxBytes: number | undefined;
  let maxEntries: number | undefined;
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!allowedVerifyRunOptionKeys.has(key)) throw new SyntaxError("Unknown verifyRun option");
    const val = raw[key];
    if (val === undefined) continue;
    if (key === "maxBytes") {
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0)
        throw new SyntaxError("Invalid maxBytes");
      maxBytes = val;
    } else if (key === "maxEntries") {
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1)
        throw new SyntaxError("Invalid maxEntries");
      maxEntries = val;
    } else {
      if (typeof val !== "boolean") throw new SyntaxError("Invalid boolean option");
      if (key === "checkLinks") checkLinks = val;
      else if (key === "checkSensitivity") checkSensitivity = val;
      else if (key === "allowSensitivityOverride") allowSensitivityOverride = val;
      else if (key === "checkExtraFiles") checkExtraFiles = val;
      else if (key === "requireChangeRequestLink") requireChangeRequestLink = val;
    }
  }
  return {
    ...(checkLinks === undefined ? {} : { checkLinks }),
    ...(checkSensitivity === undefined ? {} : { checkSensitivity }),
    ...(allowSensitivityOverride === undefined ? {} : { allowSensitivityOverride }),
    ...(checkExtraFiles === undefined ? {} : { checkExtraFiles }),
    ...(requireChangeRequestLink === undefined ? {} : { requireChangeRequestLink }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxEntries === undefined ? {} : { maxEntries }),
  };
}

function parseRef(raw: unknown): EvidenceRef {
  if (!isPlainObject(raw)) throw new SyntaxError("Invalid evidence ref");
  if (!Object.is(raw.version, 1)) throw new SyntaxError("Invalid evidence ref version");
  const repo = requireSafeString(raw.repo, "ref.repo");
  const runId = requireSafeString(raw.runId, "ref.runId");
  const path = requireSafeString(raw.path, "ref.path");
  const sha256 = requireSafeString(raw.sha256, "ref.sha256");
  if (!shaPattern.test(sha256)) throw new SyntaxError("Invalid ref.sha256");
  const headSha = raw.headSha === undefined ? undefined : requireSafeString(raw.headSha, "headSha");
  return {
    version: 1,
    repo,
    runId,
    path,
    sha256,
    ...(headSha === undefined ? {} : { headSha }),
  };
}

type ParsedRequest =
  | {
      readonly op: "findRefs";
      readonly root: string;
      readonly repo: string;
      readonly filter: RefFilter;
    }
  | {
      readonly op: "verifyRef";
      readonly root: string;
      readonly repo: string;
      readonly ref: EvidenceRef;
    }
  | {
      readonly op: "verifyRun";
      readonly root: string;
      readonly repo: string;
      readonly runId: string;
      readonly options?: VerifyRunOptions;
    };

function parseRequest(rawArg: string | undefined): ParsedRequest {
  if (rawArg === undefined || rawArg === "")
    throw new SyntaxError("Missing evidence proof request");
  const parsed: unknown = JSON.parse(rawArg);
  if (!isPlainObject(parsed)) throw new SyntaxError("Invalid evidence proof request");
  const root = requireSafeString(parsed.root, "root");
  if (!isAbsolute(root)) throw new SyntaxError("Evidence root must be absolute");
  const repo = requireSafeString(parsed.repo, "repo");
  const op = parsed.op;
  if (op === "findRefs") {
    if (!isPlainObject(parsed.filter)) throw new SyntaxError("Invalid findRefs filter");
    if (Object.hasOwn(parsed.filter, "headSha"))
      throw new SyntaxError("headSha is forbidden in worktree evidence proof lookup");
    const worktree = requireSafeString(parsed.filter.worktree, "filter.worktree");
    if (!isAbsolute(worktree)) throw new SyntaxError("Worktree path must be absolute");
    const path = requireSafeString(parsed.filter.path, "filter.path");
    const sha256 =
      parsed.filter.sha256 === undefined
        ? undefined
        : requireSafeString(parsed.filter.sha256, "filter.sha256");
    if (sha256 !== undefined && !shaPattern.test(sha256))
      throw new SyntaxError("Invalid filter.sha256");
    return {
      op: "findRefs",
      root,
      repo,
      filter: { worktree, path, ...(sha256 === undefined ? {} : { sha256 }) },
    };
  }
  if (op === "verifyRef") {
    return { op: "verifyRef", root, repo, ref: parseRef(parsed.ref) };
  }
  if (op === "verifyRun") {
    const runId = requireSafeString(parsed.runId, "runId");
    const options = parseVerifyRunOptions(parsed.options);
    return {
      op: "verifyRun",
      root,
      repo,
      runId,
      ...(options === undefined ? {} : { options }),
    };
  }
  throw new SyntaxError("Unknown evidence proof operation");
}

export async function writeEvidenceProof(args: string[]): Promise<void> {
  closeInheritedFds();
  if (args.length !== 1) throw new SyntaxError("Expected one evidence proof request argument");
  const req = parseRequest(args[0]);
  try {
    const loaded = loadEvidenceConfigResult({ root: req.root });
    const resolvedRoot = resolveStoreRoot(loaded.config.root, loaded.rootFromConfig);
    if (resolvedRoot !== resolve(req.root)) {
      process.stdout.write(JSON.stringify({ ok: false }));
      return;
    }
    const rootStat = lstatSync(resolvedRoot, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory()) {
      process.stdout.write(JSON.stringify({ ok: false }));
      return;
    }
    const canonicalRepo = explicitKey(req.repo, loaded.config.defaultHost);
    const marker = join(resolvedRoot, "v2", ...canonicalRepo.split("/"), ".repo.json");
    if (!lstatSync(marker, { throwIfNoEntry: false })) {
      process.stdout.write(JSON.stringify({ ok: false }));
      return;
    }
    const store = createEvidenceStore({ root: resolvedRoot });
    const repoStore = store.openRepo(canonicalRepo);
    if (req.op === "findRefs") {
      const result = await repoStore.findRefs(req.filter);
      process.stdout.write(JSON.stringify({ ok: true, result }));
      return;
    }
    if (req.op === "verifyRef") {
      const result = await repoStore.verifyRef(req.ref);
      process.stdout.write(JSON.stringify({ ok: true, result }));
      return;
    }
    const result = await repoStore.verifyRun(req.runId, req.options);
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch {
    // Never leak store error payloads, matched secrets, or URL userinfo.
    process.stdout.write(JSON.stringify({ ok: false }));
  }
}
