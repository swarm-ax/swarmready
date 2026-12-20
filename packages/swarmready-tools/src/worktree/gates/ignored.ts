import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";

import { shellQuote } from "../../shared/output.ts";
import { exported, exportedSet, statPin, type CheckoutEvidenceCandidate } from "../export-proof.ts";
import type { Gate, Context, Failure } from "../gate.ts";
import { inspectionTimeout } from "../git.ts";
import {
  disposableError,
  emptyIgnoredPolicy,
  validDisposable,
  type IgnoredPolicy,
} from "../ignored-policy.ts";
import { matches } from "../pattern.ts";

// --no-empty-directory can omit ignored files in a mixed untracked directory.
const list = ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Only prune when a literal prefix covers every descendant and no other
// classification can overlap. A leading wildcard always requires inspection.
export function disposableTree(prefix: string, policy: IgnoredPolicy): boolean {
  if (policy.disposable?.some((pattern) => !validDisposable(pattern)) === true) return false;
  const possible = (pattern: string) => {
    const literal = pattern.split("*", 1)[0] ?? "";
    return prefix.startsWith(literal) || literal.startsWith(prefix);
  };
  return (
    policy.disposable?.some(
      (pattern) => pattern.endsWith("*") && prefix.startsWith(pattern.slice(0, -1)),
    ) === true &&
    policy.evidence?.some(possible) !== true &&
    policy.copiedConfig?.some(possible) !== true
  );
}

export const gate: Gate = {
  order: 80,
  reasons: [
    "ambiguous-ignored",
    "unknown-ignored-limit",
    "evidence-export-proof",
    "ignored-inspection-failed",
  ],
  check(context) {
    return inspectIgnored(
      context.target,
      context.git,
      context.options,
      context.entry.path,
      context.admin,
      context,
    );
  },
};

export async function inspectIgnored(
  target: Context["target"],
  git: Context["git"],
  options: Context["options"],
  registeredPath: string,
  admin: Context["admin"],
  recordTo?: Context,
): Promise<Failure | undefined> {
  const policy = options.ignored ?? emptyIgnoredPolicy();
  const command =
    "git -C " + shellQuote(registeredPath) + " -c core.excludesFile=/dev/null " + list.join(" ");
  const failure = { reason: "ignored-inspection-failed", next: command };
  if (target === undefined) return failure;
  const excluded = options.excludedSubtrees?.get(target) ?? [];
  const isExcluded = (fullPath: string) =>
    excluded.some((prefix) => fullPath === prefix || fullPath.startsWith(prefix + "/"));
  for (const pattern of policy.disposable ?? []) {
    if (!validDisposable(pattern)) {
      const error = disposableError(pattern);
      return { reason: "ignored-inspection-failed", next: error.message + " " + error.nextAction };
    }
  }
  const root = target;
  const next = policy.classifyCommand ?? command;
  let unknown = 0n;
  const limit = policy.unknownBytes;
  const clock = options.monotonic ?? (() => performance.now());
  const localDeadline = clock() + inspectionTimeout;
  const deadline =
    options.deadlineMs === undefined ? localDeadline : Math.min(localDeadline, options.deadlineMs);
  const expired = () => clock() >= deadline;
  const proofDeadline =
    options.proof?.timeoutMs === undefined
      ? deadline
      : options.deadlineMs === undefined
        ? clock() + options.proof.timeoutMs
        : Math.min(options.deadlineMs, clock() + options.proof.timeoutMs);
  const proofExpired = () => clock() >= proofDeadline;
  const proofRemaining = () => proofDeadline - clock();
  const evidenceFiles: NonNullable<Context["evidenceFiles"]> = [];
  const ignoredEntries: NonNullable<Context["ignoredEntries"]> = [];
  const prunedDisposable: NonNullable<Context["prunedDisposable"]> = [];

  const pending: CheckoutEvidenceCandidate[] = [];
  let bytes = 0;
  const refused = {
    reason: "evidence-export-proof",
    next: policy.exportCommand ?? "swarmready help worktree",
  };
  async function visit(path: string, directory: boolean): Promise<Failure | undefined> {
    if (expired()) return failure;
    const full = join(root, path);
    if (isExcluded(full)) return undefined;
    const stat = lstatSync(full);
    if (directory) {
      if (!stat.isDirectory()) return failure;
      const prefix = path + "/";
      if (disposableTree(prefix, policy)) {
        const rule =
          policy.disposable?.find(
            (pattern) => pattern.endsWith("*") && prefix.startsWith(pattern.slice(0, -1)),
          ) ?? "";
        prunedDisposable.push({ prefix, rule, dev: String(stat.dev), ino: String(stat.ino) });
        return undefined;
      }
      const handle = opendirSync(full);
      try {
        for (let child = handle.readSync(); child; child = handle.readSync()) {
          if (expired()) return failure;
          const name = child.name;
          // UTF-8 replacement can alias another entry. Never look it up.
          if (name.includes("\uFFFD")) return failure;
          const childFull = join(full, name);
          if (isExcluded(childFull)) continue;
          if (name === ".git")
            return {
              reason: "ignored-inspection-failed",
              next: "git -C " + shellQuote(full) + " rev-parse --absolute-git-dir",
            };
          const block = await visit(prefix + name, child.isDirectory());
          if (block) return block;
        }
      } finally {
        handle.closeSync();
      }
      return undefined;
    }
    const match = (pattern: string) => matches(pattern, path);
    const evidence = policy.evidence?.some(match) === true;
    if (evidence && options.proof?.mode === "set" && !stat.isFile()) return refused;
    if ((!stat.isFile() && !stat.isSymbolicLink()) || !Number.isSafeInteger(stat.size))
      return failure;
    const kind = stat.isSymbolicLink() ? "symlink" : "file";
    if (evidence) {
      if (options.proof?.mode === "set") {
        const pin = lstatSync(full, { bigint: true });
        bytes += stat.size;
        if (
          !pin.isFile() ||
          pin.nlink !== 1n ||
          pending.length >= (options.proof.set?.maxEntries ?? 10000) ||
          bytes > (options.proof.set?.maxBytes ?? 256 * 1024 * 1024)
        )
          return refused;
        pending.push({ relPath: path, size: stat.size, pin: statPin(pin) });
        return undefined;
      }
      const proofTimeout = { hit: false };
      const verified =
        stat.isFile() &&
        (await exported(
          options.proof,
          root,
          path,
          stat.size,
          admin,
          proofExpired,
          proofRemaining,
          () => {
            proofTimeout.hit = true;
          },
        ));
      if (proofTimeout.hit || proofExpired()) return failure;
      if (!verified)
        return {
          reason: "evidence-export-proof",
          next: policy.exportCommand ?? "swarmready help worktree",
        };
      evidenceFiles.push({ relPath: path, size: stat.size });
      ignoredEntries.push({ path, kind, size: stat.size, classification: "evidence" });
      return undefined;
    }
    const disposable = policy.disposable?.some(match) === true;
    const copied = policy.copiedConfig?.some(match) === true;
    if (disposable && copied) return { reason: "ambiguous-ignored", next };
    if (disposable) {
      ignoredEntries.push({ path, kind, size: stat.size, classification: "disposable" });
      return undefined;
    }
    if (copied) {
      // Never read or record copiedConfig file contents (WL-copied-ignored-config).
      ignoredEntries.push({ path, kind, size: stat.size, classification: "copied-config" });
      return undefined;
    }
    unknown += BigInt(stat.size);
    if (limit === undefined || !Number.isSafeInteger(limit) || unknown > BigInt(limit))
      return { reason: "unknown-ignored-limit", next };
    ignoredEntries.push({ path, kind, size: stat.size, classification: "unknown" });
    return undefined;
  }

  try {
    const raw = await git(root, [...list, "-z"]);
    if (clock() >= deadline) return failure;
    const names = decoder.decode(raw).split("\0");
    if (names.pop() !== "") return failure;
    for (const [index, name] of names.entries()) {
      if (expired()) return failure;
      const directory = name.endsWith("/");
      // Git may report a directory together with its individually ignored children.
      if (directory && names[index + 1]?.startsWith(name) === true) continue;
      const path = directory ? name.slice(0, -1) : name;
      const parts = path.split("/");
      if (parts.some((part) => !part || part === "." || part === "..")) return failure;
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        if (expired()) return failure;
        parent = join(parent, part);
        if (!lstatSync(parent).isDirectory()) return failure;
      }
      const block = await visit(path, directory);
      if (block) return block;
    }
    if (names.length && expired()) return failure;
  } catch {
    return failure;
  }
  if (pending.length) {
    const result = await exportedSet(
      options.proof,
      root,
      pending,
      admin,
      proofExpired,
      proofRemaining,
    );
    if (result.timedOut === true || proofExpired()) return failure;
    if (!result.ok || !result.members || result.setDigest === undefined || !result.runs)
      return refused;
    for (const { path, bytes: size, sha256 } of result.members) {
      const id = result.runByPath?.get(path);
      if (id === undefined) return refused;
      const proofRef = "set:v1:" + result.setDigest + ":" + id;
      evidenceFiles.push({ relPath: path, size, sha256, proofRef });
      ignoredEntries.push({ path, size, kind: "file", classification: "evidence", proofRef });
    }
    if (recordTo) recordTo.evidenceSetProof = { setDigest: result.setDigest, runs: result.runs };
  }
  if (recordTo !== undefined) {
    recordTo.evidenceFiles = evidenceFiles;
    recordTo.ignoredEntries = ignoredEntries;
    recordTo.prunedDisposable = prunedDisposable;
  }
  return undefined;
}
