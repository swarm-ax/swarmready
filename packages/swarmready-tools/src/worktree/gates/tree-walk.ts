import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { shellQuote } from "../../shared/output.ts";
import { defaultMinIdleHours, type TreeStat } from "../gate.ts";
import { mountReadOnly } from "../mounts.ts";
import { treeGate } from "../tree.ts";

export function unremovableNext(target: string): string {
  return "chmod -R u+rwX " + shellQuote(target) + " # or fix ownership/mount before retrying";
}

export function moveUnderOwnedDirNext(target: string): string {
  return (
    "git worktree move " +
    shellQuote(target) +
    " <dir-you-own> # move the worktree under a directory you own before retrying"
  );
}

export type RemovabilityRootResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly next: string };

function ownedWritableDir(stat: TreeStat, euid: number | undefined): boolean {
  if (!stat.isDir) return false;
  if (euid !== undefined && stat.uid !== euid) return false;
  return (stat.mode & 0o700) === 0o700;
}

function readTreeStat(path: string, lstat?: (path: string) => TreeStat): TreeStat {
  if (lstat !== undefined) return lstat(path);
  const st = lstatSync(path);
  return { isDir: st.isDirectory(), uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
}

// F15 best-effort removability precheck for parent dirs and mount read-only status.
// Sticky parents not owned by euid are accepted only when owned by root (e.g. /tmp,
// with world write+search) AND the entry itself is owned by euid with u+rwx.
// A sticky parent owned by another non-root user advises moving the worktree.
export function checkRemovabilityRoot(
  target: string,
  admin: string,
  mountTable?: import("../mounts.ts").Table,
  lstat?: (path: string) => TreeStat,
): RemovabilityRootResult {
  const euid = process.geteuid?.();
  if (mountTable !== undefined) {
    if (mountReadOnly(mountTable, target) || mountReadOnly(mountTable, admin)) {
      return { ok: false, next: unremovableNext(target) };
    }
  }
  for (const [parentDir, rootEntry] of [
    [dirname(target), target],
    [dirname(admin), admin],
  ] as const) {
    const parentStat = readTreeStat(parentDir, lstat);
    if (!parentStat.isDir) return { ok: false, next: unremovableNext(target) };
    const entryStat = readTreeStat(rootEntry, lstat);
    if (euid === undefined || parentStat.uid === euid) {
      if ((parentStat.mode & 0o700) !== 0o700) return { ok: false, next: unremovableNext(target) };
      if (!ownedWritableDir(entryStat, euid)) return { ok: false, next: unremovableNext(target) };
    } else if ((parentStat.mode & 0o1000) !== 0) {
      if (parentStat.uid === 0) {
        if ((parentStat.mode & 0o003) !== 0o003)
          return { ok: false, next: unremovableNext(target) };
        if (!ownedWritableDir(entryStat, euid)) return { ok: false, next: unremovableNext(target) };
      } else {
        return { ok: false, next: moveUnderOwnedDirNext(target) };
      }
    } else {
      return { ok: false, next: unremovableNext(target) };
    }
  }
  return { ok: true };
}

function insideExcluded(path: string, excluded: readonly string[]): boolean {
  return excluded.some((prefix) => path === prefix || path.startsWith(prefix + sep));
}

export const gate = treeGate(64, ["recent-activity", "unremovable-entry"], (context) => {
  const { target, entry, admin, registeredPaths, options, retry } = context;
  const excluded = options.excludedSubtrees?.get(target) ?? [];
  const nested = {
    reason: "nested-repository",
    next:
      "find " +
      shellQuote(target) +
      " " +
      shellQuote(admin) +
      " -mindepth 1 -name .git ! -samefile " +
      shellQuote(join(target, ".git")) +
      " -print -prune -o -name objects -type d -exec test -f {}/../HEAD \\; -print -prune",
  };
  if (
    registeredPaths.some(
      (path) =>
        !insideExcluded(path, excluded) &&
        (path.startsWith(target + sep) || path.startsWith(entry.path + sep)),
    )
  )
    return nested;
  const clock = options.monotonic ?? (() => performance.now());
  const walkDeadline = clock() + (options.walkBudgetMs ?? 1000);
  const deadline =
    options.deadlineMs === undefined ? walkDeadline : Math.min(walkDeadline, options.deadlineMs);
  const cutoff =
    (options.now ?? Date.now)() - (options.minIdleHours ?? defaultMinIdleHours) * 3600000;
  const incomplete = { reason: "inspection-incomplete", next: retry };
  const unremovable = { reason: "unremovable-entry", next: unremovableNext(target) };
  const euid = process.geteuid?.();
  const mountTable = context.mountTable ?? options.mountTable;
  const rootCheck = checkRemovabilityRoot(target, admin, mountTable, options.treeLstat);
  if (!rootCheck.ok) return { reason: "unremovable-entry", next: rootCheck.next };
  const stack = [target, admin];
  const recent = { reason: "recent-activity", next: retry };
  while (stack.length) {
    if (clock() >= deadline) return incomplete;
    const path = stack.pop();
    if (path === undefined) return incomplete;
    if (insideExcluded(path, excluded)) continue;
    const stat = readTreeStat(path, options.treeLstat);
    if (stat.mtimeMs > cutoff) return recent;
    if (!stat.isDir) continue;
    if (!(stat.mode & 0o444)) return incomplete;
    if (!ownedWritableDir(stat, euid)) return unremovable;
    const sticky = (stat.mode & 0o1000) !== 0;
    const names = readdirSync(path, { withFileTypes: true });
    // Dirent decodes names. Check the raw bytes only when decoding may have lost data.
    if (
      names.some((item) => item.name.includes("\uFFFD")) &&
      readdirSync(path, { encoding: "buffer" }).some(
        (raw) => !Buffer.from(raw.toString()).equals(raw),
      )
    )
      return incomplete;
    const entries = new Set<string>();
    for (const item of names) {
      const name = item.name;
      if (clock() >= deadline) return incomplete;
      const child = join(path, name);
      if (insideExcluded(child, excluded)) continue;
      if (name === ".git" && path !== target) return nested;
      entries.add(name);
      if (item.isDirectory()) stack.push(child);
      else {
        const childStat = readTreeStat(child, options.treeLstat);
        if (childStat.mtimeMs > cutoff) return recent;
        if (sticky && euid !== undefined && childStat.uid !== euid) return unremovable;
      }
    }
    if (
      entries.has("HEAD") &&
      entries.has("objects") &&
      (entries.has("config") || entries.has("refs"))
    )
      return nested;
  }
  if (clock() >= deadline) return incomplete;
  return undefined;
});
