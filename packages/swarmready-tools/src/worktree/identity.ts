import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { readOptional } from "../shared/files.ts";
import type { Context } from "./gate.ts";
import {
  inspectionTimeout,
  isInspectionTimeout,
  outsideBatch,
  outsideLstatBatch,
  type GitInspection,
} from "./git.ts";
import type { Candidate } from "./identity-batch.ts";
import type { CheckoutPins, InodePin } from "./journal.ts";
import type { Registration } from "./registrations.ts";
import { StalledWitnessError } from "./witness-context.ts";

// Resolve the way Git does: a relative path joins the physical directory
// before symlinks are resolved, so link/.. follows the link.
function physical(base: string, path: string) {
  return isAbsolute(path) ? path : base + "/" + path;
}

// The classifier's tolerant reading never authorizes a checkout by itself.
// Verification requires the strict layout and the same admin directory.
function links(entry: Registration, expected: Candidate, common: string) {
  const { target } = expected;
  const pointer = join(target, ".git");
  const stat = lstatSync(pointer, { bigint: true });
  if (!stat.isFile() || !(stat.mode & 0o444n)) return false;
  const link = readOptional(pointer);
  if (link === undefined || !link.startsWith("gitdir: ")) return false;
  const forward = physical(target, link.slice(8).replace(/\n$/u, ""));
  const admin = expected.admin;
  if (dirname(admin) !== join(common, "worktrees")) return false;
  const back = readOptional(join(admin, "gitdir"))?.replace(/\n$/u, "");
  if (back === undefined || back === "") return false;
  // Absolute admin records retain the registered spelling, even for a valid alias.
  if (isAbsolute(back) && back !== join(entry.path, ".git")) return false;
  const gitPin: InodePin = {
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  };
  return { paths: [forward, physical(admin, back)], gitPin };
}

async function matches(
  entry: Registration,
  { target, admin }: Candidate,
  common: string,
  git: GitInspection,
) {
  const actual = await git(target, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
    "HEAD",
    "--symbolic-full-name",
    "HEAD",
  ]);
  const ref = entry.branch === null ? "HEAD" : "refs/heads/" + entry.branch;
  return actual.equals(Buffer.from([target, admin, common, entry.head, ref, ""].join("\n")));
}

type Input = Pick<Context, "entry" | "candidate" | "common" | "git"> & {
  readonly options?: Pick<Context["options"], "deadlineMs" | "monotonic"> | undefined;
};

const maxVerifyHelperMs = 10_000;
function verifyHelperTimeoutMs(pathCount: number): number {
  return Math.min(maxVerifyHelperMs, Math.max(inspectionTimeout, 1500 + pathCount * 75));
}

export type VerifyOutcome =
  | { readonly kind: "verified"; readonly admin: string; readonly pins: CheckoutPins }
  | { readonly kind: "timeout" }
  | { readonly kind: "unreadable" };

// Batch each phase separately. Only validated links reach Git. Recheck
// target, .git pointer, and admin pins after Git, never from the earlier path snapshot.
export async function verifyBatch<T extends Input>(contexts: T[]): Promise<Map<T, VerifyOutcome>> {
  const outcomes = new Map<T, VerifyOutcome>();
  let deadlineMs: number | undefined;
  let monotonic: (() => number) | undefined;
  for (const context of contexts) {
    outcomes.set(context, { kind: "unreadable" });
    if (deadlineMs === undefined && context.options?.deadlineMs !== undefined)
      deadlineMs = context.options.deadlineMs;
    if (monotonic === undefined && context.options?.monotonic !== undefined)
      monotonic = context.options.monotonic;
  }
  const now = monotonic ?? (() => performance.now());
  const markRemainingTimeouts = (fromIndex: number): void => {
    for (let k = fromIndex; k < contexts.length; k++) {
      const ctx = contexts[k];
      if (ctx !== undefined && ctx.candidate !== undefined) outcomes.set(ctx, { kind: "timeout" });
    }
  };
  const computeHelperBudget = (pathCount: number): number | undefined => {
    const scaled = verifyHelperTimeoutMs(pathCount);
    if (deadlineMs === undefined) return scaled;
    const remaining = Math.floor(deadlineMs - now());
    if (!(remaining > 0)) return undefined;
    return Math.min(scaled, remaining);
  };

  for (let start = 0; start < contexts.length; start += 32) {
    if (deadlineMs !== undefined && !(Math.floor(deadlineMs - now()) > 0)) {
      markRemainingTimeouts(start);
      break;
    }
    const rows = contexts.slice(start, start + 32).flatMap((context) => {
      const { candidate, entry, common } = context;
      if (!candidate) return [];
      try {
        const result = links(entry, candidate, common);
        return result !== false
          ? [{ context, candidate, paths: result.paths, gitPin: result.gitPin }]
          : [];
      } catch {
        return [];
      }
    });
    if (!rows.length) continue;
    const paths = rows.flatMap((row) => row.paths);
    const pathsBudget = computeHelperBudget(paths.length);
    if (pathsBudget === undefined) {
      for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
      markRemainingTimeouts(start + 32);
      break;
    }
    let resolved: (string | null)[];
    try {
      resolved = await outsideBatch("paths", paths, pathsBudget);
    } catch (error) {
      if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
        for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
        markRemainingTimeouts(start + 32);
        break;
      }
      if (isInspectionTimeout(error)) {
        for (const row of rows) outcomes.set(row.context, { kind: "timeout" });
      }
      continue;
    }
    const matched: typeof rows = [];
    let stalled = false;
    for (let i = 0; i < rows.length; i += 5) {
      const groupStalled = await Promise.all(
        rows.slice(i, i + 5).map(async (row, j): Promise<boolean> => {
          const { candidate, context } = row;
          const index = 2 * (i + j);
          if (
            resolved[index] !== candidate.admin ||
            resolved[index + 1] !== join(candidate.target, ".git")
          )
            return false;
          try {
            if (await matches(context.entry, candidate, context.common, context.git))
              matched.push(row);
          } catch (error) {
            if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
              outcomes.set(context, { kind: "timeout" });
              return true;
            }
            if (isInspectionTimeout(error)) outcomes.set(context, { kind: "timeout" });
          }
          return false;
        }),
      );
      if (groupStalled.includes(true)) {
        stalled = true;
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
        for (let r = i + 5; r < rows.length; r++) {
          const row = rows[r];
          if (row === undefined) continue;
          const index = 2 * r;
          if (
            resolved[index] === row.candidate.admin &&
            resolved[index + 1] === join(row.candidate.target, ".git")
          )
            outcomes.set(row.context, { kind: "timeout" });
        }
        markRemainingTimeouts(start + 32);
        break;
      }
    }
    if (stalled) break;
    if (!matched.length) continue;
    const statPaths: Buffer[] = [];
    for (const { candidate } of matched) {
      statPaths.push(
        Buffer.from(candidate.target, "utf8"),
        Buffer.from(join(candidate.target, ".git"), "utf8"),
        Buffer.from(candidate.admin, "utf8"),
      );
    }
    const lstatBudget = computeHelperBudget(statPaths.length);
    if (lstatBudget === undefined) {
      for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
      markRemainingTimeouts(start + 32);
      break;
    }
    let stats: Awaited<ReturnType<typeof outsideLstatBatch>>;
    try {
      stats = await outsideLstatBatch(statPaths, lstatBudget);
    } catch (error) {
      if (error instanceof StalledWitnessError && error.witnessPath !== undefined) {
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
        markRemainingTimeouts(start + 32);
        break;
      }
      if (isInspectionTimeout(error)) {
        for (const row of matched) outcomes.set(row.context, { kind: "timeout" });
      }
      continue;
    }
    matched.forEach(({ candidate, context, gitPin }, i) => {
      const targetStat = stats[3 * i];
      const gitStat = stats[3 * i + 1];
      const adminStat = stats[3 * i + 2];
      if (
        targetStat?.status !== "present" ||
        targetStat.kind !== "dir" ||
        gitStat?.status !== "present" ||
        gitStat.kind !== "file" ||
        gitStat.dev !== gitPin.dev ||
        gitStat.ino !== gitPin.ino ||
        gitStat.birthtimeNs !== gitPin.birthtimeNs ||
        adminStat?.status !== "present" ||
        adminStat.kind !== "dir" ||
        adminStat.dev !== candidate.dev ||
        adminStat.ino !== candidate.ino
      )
        return;
      outcomes.set(context, {
        kind: "verified",
        admin: candidate.admin,
        pins: {
          target: {
            dev: targetStat.dev,
            ino: targetStat.ino,
            birthtimeNs: targetStat.birthtimeNs,
          },
          gitFile: {
            dev: gitStat.dev,
            ino: gitStat.ino,
            birthtimeNs: gitStat.birthtimeNs,
          },
          admin: {
            dev: adminStat.dev,
            ino: adminStat.ino,
            birthtimeNs: adminStat.birthtimeNs,
          },
        },
      });
    });
  }
  return outcomes;
}

export async function verified(
  entry: Registration,
  candidate: Candidate,
  common: string,
  git: GitInspection,
): Promise<string | false> {
  const input = { entry, candidate, common, git };
  const outcome = (await verifyBatch([input])).get(input);
  return outcome?.kind === "verified" ? outcome.admin : false;
}
