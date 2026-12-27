import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  type BigIntStats,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

import type {
  EvidenceRef,
  RefFilter,
  RefResult,
  RunVerificationResult,
  VerifyRunOptions,
} from "../evidence/types.ts";
import {
  compareUtf8,
  computeSetDigest,
  isSafeSetPath,
  type EvidenceSetMember,
} from "../shared/evidence-set.ts";
import { isTimestamp } from "../shared/files.ts";
import { EvidenceProofTimeoutError, outside } from "./git.ts";
import { closeOnExec } from "./lock-dir.ts";

export type EvidenceAdapter = {
  findRefs: (filter: RefFilter, timeoutMs?: number) => Promise<EvidenceRef[]>;
  verifyRef: (ref: EvidenceRef, timeoutMs?: number) => Promise<RefResult>;
  verifyRun?: (
    runId: string,
    options?: VerifyRunOptions,
    timeoutMs?: number,
  ) => Promise<RunVerificationResult>;
};

export const missingStore: EvidenceAdapter = {
  findRefs: () => Promise.resolve([]),
  verifyRef: (ref) => Promise.resolve({ ok: false, ref, reason: "run-not-found" }),
  verifyRun: (runId) =>
    Promise.resolve({
      ok: false,
      version: 1,
      repo: "",
      runId,
      issues: [{ path: "", reason: "run-not-found" }],
    }),
};

export type ProofMode = "file" | "set";

export interface SetProofOptions {
  /** Allow disjoint complete runs to partition the checkout evidence set (default: false = one complete run). */
  readonly allowMultipleRuns?: boolean;
  /** Verify store index, change-request, and import links (default: true). */
  readonly checkLinks?: boolean;
  /** Re-screen stored run paths and bytes against active sensitivity policy (default: true). */
  readonly checkSensitivity?: boolean;
  /** Allow manifest.sensitivityOverride.approved === true (default: false). */
  readonly allowSensitivityOverride?: boolean;
  /** Reject stray/unlisted files inside runs/<runId>/files/ (default: true). */
  readonly checkExtraFiles?: boolean;
  /** Require at least one valid change-request link on each verified run (default: false). */
  readonly requireChangeRequestLink?: boolean;
  /** Max combined bytes across the checkout evidence set (default: 256 * 1024 * 1024). */
  readonly maxBytes?: number;
  /** Max evidence files in the checkout set (default: 10_000). */
  readonly maxEntries?: number;
  /** Max candidate runs verified per anchor before failing closed (default: 16). */
  readonly maxCandidateRuns?: number;
}

export interface ProofPolicy {
  store: EvidenceAdapter;
  repo: string;
  root: string;
  neededUntil: number;
  now: () => number;
  /** "file" (default when omitted) = legacy per-file proof; "set" = complete set-digest + full-run proof. */
  mode?: ProofMode;
  /** Options applied when mode === "set". */
  set?: SetProofOptions;
  /** Optional timeout bound in milliseconds for supervised proof checks. */
  timeoutMs?: number;
  /** Optional max file byte cap for file-mode proof checks. */
  maxBytes?: number;
}

export interface CheckoutEvidenceCandidate {
  readonly relPath: string;
  readonly sha256?: string;
  readonly size: number;
  /** Optional stat pin captured during the ignored walk for TOCTOU verification. */
  readonly pin?: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  };
}

export interface VerifiedSetRun {
  readonly runId: string;
  readonly setDigest: string;
  readonly sourceSetDigest: string;
  readonly memberCount: number;
  readonly logicalBytes: number;
}

export interface ExportedSetResult {
  readonly ok: boolean;
  /** Present when ok === true: canonical set digest over the full checkout evidence set. */
  readonly setDigest?: string;
  /** Present when ok === true: hashed checkout members in canonical path order. */
  readonly members?: readonly EvidenceSetMember[];
  /** Present when ok === true: verified run(s) covering the checkout evidence set. */
  readonly runs?: readonly VerifiedSetRun[];
  /** True when aborted due to expired() rather than missing/invalid proof. */
  readonly timedOut?: boolean;
  readonly treeChanged?: boolean;
  readonly runByPath?: ReadonlyMap<string, string>;
}
function digest(file: string, size: number, expired: () => boolean) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size) return undefined;
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(65536);
    let total = 0;
    while (total <= size) {
      if (expired()) return undefined;
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) return total === size ? hash.digest("hex") : undefined;
      hash.update(buffer.subarray(0, count));
      total += count;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function relativeObject(path: string) {
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function callTimeout(proof: ProofPolicy, remainingMs?: () => number): number | undefined {
  if (remainingMs !== undefined) {
    const remaining = Math.floor(remainingMs());
    if (remaining <= 0) return 0;
    return proof.timeoutMs === undefined ? remaining : Math.min(remaining, proof.timeoutMs);
  }
  return proof.timeoutMs;
}

export async function exported(
  proof: ProofPolicy | undefined,
  worktree: string,
  path: string,
  size: number,
  admin: string | undefined,
  expired: () => boolean = () => false,
  remainingMs?: () => number,
  onTimeout?: () => void,
): Promise<boolean> {
  try {
    if (!proof || admin === undefined || proof.store === missingStore || expired()) return false;
    if (proof.maxBytes !== undefined && size > proof.maxBytes) return false;
    const { store } = proof;
    const sha256 = digest(join(worktree, path), size, expired);
    if (sha256 === undefined || expired()) return false;
    const findCap = callTimeout(proof, remainingMs);
    if (findCap !== undefined && findCap <= 0) {
      onTimeout?.();
      return false;
    }
    // Passing headSha would switch to the commit index shared by other checkouts.
    const refs = await store.findRefs({ worktree, path, sha256 }, findCap);
    if (!refs.length || expired()) return false;
    const rootCap = callTimeout(proof, remainingMs);
    if (rootCap !== undefined && rootCap <= 0) {
      onTimeout?.();
      return false;
    }
    const root = await outside("real", proof.root, "", rootCap);
    if (root === worktree || root.startsWith(worktree + "/")) return false;
    if (root === admin || root.startsWith(admin + "/")) return false;
    for (const ref of refs) {
      if (expired()) return false;
      if (
        !Object.is(ref.version, 1) ||
        !proof.repo ||
        ref.repo !== proof.repo ||
        ref.sha256 !== sha256 ||
        !relativeObject(ref.path) ||
        !relativeObject(ref.runId) ||
        ref.runId.includes("/")
      )
        continue;
      const { repo, runId, path: storedPath, headSha: storedHead } = ref;
      const verifyCap = callTimeout(proof, remainingMs);
      if (verifyCap !== undefined && verifyCap <= 0) {
        onTimeout?.();
        return false;
      }
      const result = await store.verifyRef(ref, verifyCap);
      if (!result.ok || result.bytes !== size) continue;
      const actual = result.ref;
      if (
        !Object.is(actual.version, 1) ||
        actual.repo !== repo ||
        actual.runId !== runId ||
        actual.path !== storedPath ||
        actual.sha256 !== sha256 ||
        actual.headSha !== storedHead
      )
        continue;
      // Scheduled pruning is advisory. Only a live pin prevents early eviction.
      const now = proof.now();
      if (!Number.isFinite(now) || !Number.isFinite(proof.neededUntil) || proof.neededUntil < now)
        return false;
      if (
        result.retention.pins.some(
          ({ pinId, expiresAt }) =>
            pinId.trim() !== "" &&
            (expiresAt === null ||
              (isTimestamp(expiresAt) && Date.parse(expiresAt) > proof.neededUntil)),
        )
      )
        return true;
    }
  } catch (error) {
    if (error instanceof EvidenceProofTimeoutError) onTimeout?.();
    // A store failure must not leak an error payload or grant clearance.
  }
  return false;
}

export function withNeededUntil(proof: ProofPolicy, neededUntil: number): ProofPolicy {
  return { ...proof, neededUntil: Math.max(proof.neededUntil, neededUntil) };
}

export function statPin(s: BigIntStats): NonNullable<CheckoutEvidenceCandidate["pin"]> {
  return { dev: s.dev, ino: s.ino, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs };
}
function unchanged(a: NonNullable<CheckoutEvidenceCandidate["pin"]>, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function checkoutRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    throw error;
  }
}

export function hashLeaf(
  path: string,
  size: number,
  pin: CheckoutEvidenceCandidate["pin"],
  expired: () => boolean,
): string | undefined {
  if (expired()) return undefined;
  const st = lstatSync(path, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.size !== BigInt(size) || (pin && !unchanged(pin, st)))
    return undefined;
  const fd = openSync(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW |
      (process.platform === "linux" ? closeOnExec : 0),
  );
  try {
    const matches = (s: BigIntStats) =>
      s.isFile() && s.nlink === 1n && s.size === st.size && unchanged(statPin(st), s);
    if (!matches(fstatSync(fd, { bigint: true }))) return undefined;
    const hash = createHash("sha256"),
      buffer = Buffer.alloc(65536);
    let total = 0;
    while (!expired()) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) {
        if (
          total !== size ||
          !matches(fstatSync(fd, { bigint: true })) ||
          !matches(lstatSync(path, { bigint: true }))
        )
          return undefined;
        return hash.digest("hex");
      }
      total += count;
      if (total > size) return undefined;
      hash.update(buffer.subarray(0, count));
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function current(proof: ProofPolicy) {
  const now = proof.now();
  return Number.isFinite(now) && Number.isFinite(proof.neededUntil) && proof.neededUntil >= now;
}
async function cover(
  proof: ProofPolicy,
  worktree: string,
  members: EvidenceSetMember[],
  limit: number,
  expired: () => boolean,
  remainingMs?: () => number,
): Promise<ExportedSetResult> {
  const setDigest = computeSetDigest(members);
  if (setDigest === undefined) return { ok: false };
  const { store, repo, set = {} } = proof;
  const uncovered = new Map(members.map((m) => [m.path, m]));
  const tried = new Set<string>(),
    runs: VerifiedSetRun[] = [],
    runByPath = new Map<string, string>();
  const controller = new AbortController();
  const { allowMultipleRuns, maxCandidateRuns: _limit, ...options } = set;
  // A synchronous local store can poll the deadline between chunks even while timers cannot run.
  const verifyOptions: VerifyRunOptions = {
    ...options,
    signal: controller.signal,
    pollDeadline() {
      if (expired()) controller.abort();
    },
  };
  while (uncovered.size) {
    const anchor = uncovered.values().next().value;
    if (!anchor || expired()) return { ok: false, ...(expired() ? { timedOut: true } : {}) };
    const findCap = callTimeout(proof, remainingMs);
    if (findCap !== undefined && findCap <= 0) return { ok: false, timedOut: true };
    const refs = await store.findRefs(
      { worktree, path: anchor.path, sha256: anchor.sha256 },
      findCap,
    );
    let count = 0;
    for (const ref of refs) {
      if (expired()) return { ok: false, timedOut: true };
      const { runId } = ref;
      if (
        !Object.is(ref.version, 1) ||
        ref.repo !== repo ||
        ref.sha256 !== anchor.sha256 ||
        !isSafeSetPath(ref.path) ||
        !isSafeSetPath(runId) ||
        !/^[a-zA-Z0-9._-]+$/u.test(runId) ||
        tried.has(runId)
      )
        continue;
      if (++count > limit) break;
      tried.add(runId);
      const verifyCap = callTimeout(proof, remainingMs);
      if (verifyCap !== undefined && verifyCap <= 0) {
        controller.abort();
        return { ok: false, timedOut: true };
      }
      const res = await store.verifyRun?.(runId, verifyOptions, verifyCap);
      if (expired()) {
        controller.abort();
        return { ok: false, timedOut: true };
      }
      if (
        res?.ok !== true ||
        !Object.is(res.version, 1) ||
        res.repo !== repo ||
        res.runId !== runId ||
        res.source.worktree !== worktree ||
        res.linksVerified !== (set.checkLinks !== false) ||
        res.sensitivityVerified !== (set.checkSensitivity !== false) ||
        (set.allowSensitivityOverride !== true && res.sensitivityOverrideApproved !== false) ||
        res.members.length > uncovered.size ||
        res.members.length !== res.summary.fileCount ||
        (allowMultipleRuns !== true && res.members.length !== members.length)
      )
        continue;
      const stored = computeSetDigest(
        res.members.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
      );
      if (stored === undefined || stored !== res.setDigest) continue;
      const source = res.members.map((m) => ({
        path: m.sourcePath ?? "",
        bytes: m.bytes,
        sha256: m.sha256,
      }));
      const subset = computeSetDigest(source);
      if (
        subset === undefined ||
        subset !== res.sourceSetDigest ||
        (allowMultipleRuns !== true && subset !== setDigest) ||
        !source.some((m) => m.path === anchor.path) ||
        source.some((m) => {
          const expected = uncovered.get(m.path);
          return !expected || expected.bytes !== m.bytes || expected.sha256 !== m.sha256;
        }) ||
        source.reduce((sum, m) => sum + m.bytes, 0) !== res.summary.logicalBytes
      )
        continue;
      if (
        !current(proof) ||
        !res.retention.pins.some(
          (p) =>
            p.pinId.trim() !== "" &&
            (p.expiresAt === null ||
              (isTimestamp(p.expiresAt) && Date.parse(p.expiresAt) > proof.neededUntil)),
        )
      )
        continue;
      for (const m of source) {
        uncovered.delete(m.path);
        runByPath.set(m.path, runId);
      }
      runs.push({
        runId,
        setDigest: stored,
        sourceSetDigest: subset,
        logicalBytes: res.summary.logicalBytes,
        memberCount: source.length,
      });
      break;
    }
    if (uncovered.has(anchor.path)) return { ok: false };
  }
  return { ok: true, setDigest, members, runs, runByPath };
}

async function prove(
  proof: ProofPolicy | undefined,
  worktree: string,
  input: readonly CheckoutEvidenceCandidate[],
  hashed: boolean,
  admin: string | undefined,
  expired: () => boolean,
  remainingMs?: () => number,
): Promise<ExportedSetResult> {
  const failed: ExportedSetResult = { ok: false };
  let timedOut = false;
  const stop = () => (timedOut ||= expired());
  try {
    if (stop()) return { ok: false, timedOut: true };
    if (
      !proof ||
      admin === undefined ||
      admin === "" ||
      !proof.repo ||
      proof.store === missingStore ||
      typeof proof.store.verifyRun !== "function" ||
      !current(proof)
    )
      return failed;
    const {
      maxEntries = 10000,
      maxBytes = 256 * 1024 * 1024,
      maxCandidateRuns = 16,
    } = proof.set ?? {};
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      !Number.isSafeInteger(maxEntries) ||
      !input.length ||
      input.length > maxEntries ||
      !Number.isSafeInteger(maxCandidateRuns) ||
      maxCandidateRuns < 1
    )
      return failed;
    const sorted = new Map<string, CheckoutEvidenceCandidate>();
    let total = 0;
    for (const item of input) {
      const path = item.relPath;
      const bytes = item.size;
      total += bytes;
      if (
        !isSafeSetPath(path) ||
        sorted.has(path) ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        total > maxBytes
      )
        return failed;
      sorted.set(path, item);
    }
    const rootCap = callTimeout(proof, remainingMs);
    if (rootCap !== undefined && rootCap <= 0) return { ok: false, timedOut: true };
    const root = await outside("real", proof.root, "", rootCap);
    if ([worktree, admin].some((p) => root === p || root.startsWith(p + "/"))) return failed;
    const parents = new Map<string, NonNullable<CheckoutEvidenceCandidate["pin"]>>();
    for (const item of input) {
      if (hashed) break;
      let dir = worktree;
      for (const part of item.relPath.split("/")) {
        if (stop()) return { ok: false, timedOut: true };
        if (!parents.has(dir)) {
          const stat = checkoutRead(() => lstatSync(dir, { bigint: true }));
          if (stat?.isDirectory() !== true) return { ok: false, treeChanged: true };
          parents.set(dir, statPin(stat));
        }
        dir = join(dir, part);
      }
    }
    const members: EvidenceSetMember[] = [];
    for (const [path, item] of [...sorted].sort(([a], [b]) => compareUtf8(a, b))) {
      if (!hashed) {
        const sha256 = checkoutRead(() =>
          hashLeaf(join(worktree, path), item.size, item.pin, stop),
        );
        if (stop()) return { ok: false, timedOut: true };
        if (sha256 === undefined || (item.sha256 !== undefined && item.sha256 !== sha256))
          return { ok: false, treeChanged: true };
        members.push({ path, bytes: item.size, sha256 });
      } else members.push({ path, bytes: item.size, sha256: item.sha256 ?? "" });
    }
    const stable = () => {
      for (const [path, stat] of Array.from(parents)) {
        if (
          stop() ||
          checkoutRead(() => unchanged(stat, lstatSync(path, { bigint: true }))) !== true
        )
          return false;
      }
      return true;
    };
    if (!stable()) return stop() ? { ok: false, timedOut: true } : { ok: false, treeChanged: true };
    const result = await cover(proof, worktree, members, maxCandidateRuns, stop, remainingMs);
    if (result.timedOut === true || stop()) return { ok: false, timedOut: true };
    if (!stable()) return stop() ? { ok: false, timedOut: true } : { ok: false, treeChanged: true };
    return result;
  } catch (error) {
    if (error instanceof EvidenceProofTimeoutError) return { ok: false, timedOut: true };
    return stop() ? { ok: false, timedOut: true } : failed;
  }
}
export function exportedSet(
  proof: ProofPolicy | undefined,
  worktree: string,
  candidates: readonly CheckoutEvidenceCandidate[],
  admin: string | undefined,
  expired = () => false,
  remainingMs?: () => number,
): Promise<ExportedSetResult> {
  return prove(proof, worktree, candidates, false, admin, expired, remainingMs);
}
export function exportedHashedSet(
  proof: ProofPolicy | undefined,
  worktree: string,
  members: readonly EvidenceSetMember[],
  admin: string | undefined,
  expired = () => false,
  remainingMs?: () => number,
): Promise<ExportedSetResult> {
  const candidates: CheckoutEvidenceCandidate[] = [];
  for (const m of members) candidates.push({ relPath: m.path, size: m.bytes, sha256: m.sha256 });
  return prove(proof, worktree, candidates, true, admin, expired, remainingMs);
}
