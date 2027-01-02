import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { readOptional } from "../shared/files.ts";
import type { Context } from "./gate.ts";
import { isInspectionTimeout, outsideBatch, outsideLstatBatch, type GitInspection } from "./git.ts";
import type { Candidate } from "./identity-batch.ts";
import type { CheckoutPins, InodePin } from "./journal.ts";
import type { Registration } from "./registrations.ts";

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

type Input = Pick<Context, "entry" | "candidate" | "common" | "git">;

export type VerifyOutcome =
  | { readonly kind: "verified"; readonly admin: string; readonly pins: CheckoutPins }
  | { readonly kind: "timeout" }
  | { readonly kind: "unreadable" };

// Batch each phase separately. Only validated links reach Git. Recheck
// target, .git pointer, and admin pins after Git, never from the earlier path snapshot.
export async function verifyBatch<T extends Input>(contexts: T[]): Promise<Map<T, VerifyOutcome>> {
  const outcomes = new Map<T, VerifyOutcome>();
  for (const context of contexts) outcomes.set(context, { kind: "unreadable" });
  for (let start = 0; start < contexts.length; start += 32) {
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
    const resolved = await outsideBatch(
      "paths",
      rows.flatMap((row) => row.paths),
    );
    const matched: typeof rows = [];
    for (let i = 0; i < rows.length; i += 5) {
      await Promise.all(
        rows.slice(i, i + 5).map(async (row, j) => {
          const { candidate, context } = row;
          const index = 2 * (i + j);
          if (
            resolved[index] !== candidate.admin ||
            resolved[index + 1] !== join(candidate.target, ".git")
          )
            return;
          try {
            if (await matches(context.entry, candidate, context.common, context.git))
              matched.push(row);
          } catch (error) {
            if (isInspectionTimeout(error)) outcomes.set(context, { kind: "timeout" });
          }
        }),
      );
    }
    if (!matched.length) continue;
    const statPaths: Buffer[] = [];
    for (const { candidate } of matched) {
      statPaths.push(
        Buffer.from(candidate.target, "utf8"),
        Buffer.from(join(candidate.target, ".git"), "utf8"),
        Buffer.from(candidate.admin, "utf8"),
      );
    }
    const stats = await outsideLstatBatch(statPaths);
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
