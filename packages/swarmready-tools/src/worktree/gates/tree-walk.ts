import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { shellQuote } from "../../shared/output.ts";
import { defaultMinIdleHours, type TreeStat } from "../gate.ts";
import { headReflogIsIdle } from "../head-reflog.ts";
import { mountReadOnly } from "../mounts.ts";
import { hasUserinfo } from "../remote-url.ts";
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

function formatRecentPath(path: string): string {
  if (hasUserinfo(path) || hasUserinfo(stripVTControlCharacters(path))) return "<redacted>";
  if (!/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(path)) return shellQuote(path);
  const bytes = Buffer.from(path, "utf8");
  let out = "$'";
  for (const b of bytes) {
    if (b === 0x5c) out += "\\\\";
    else if (b === 0x27) out += "\\'";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b === 0x09) out += "\\t";
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  return out + "'";
}

export function recentActivityNext(retry: string, recentPath: string, adminIndex: string): string {
  const formatted = formatRecentPath(recentPath);
  if (recentPath === adminIndex) {
    return (
      retry +
      " # recent: " +
      formatted +
      " (admin/index); use git --no-optional-locks status to keep the index unchanged"
    );
  }
  return retry + " # recent: " + formatted;
}

function statMtime(path: string, lstat?: (path: string) => TreeStat): TreeStat | undefined {
  try {
    return readTreeStat(path, lstat);
  } catch {
    return undefined;
  }
}

export type RemovabilityRootResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly next: string };

function isReadableRegularFile(stat: TreeStat, euid: number | undefined): boolean {
  if (stat.isDir || (stat.mode & 0o170000) !== 0o100000) return false;
  if (euid === undefined) return false;
  if (stat.uid === euid) return (stat.mode & 0o400) !== 0;
  return (stat.mode & 0o004) !== 0;
}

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
  const adminLogs = join(admin, "logs");
  const headLog = join(adminLogs, "HEAD");
  const adminHead = join(admin, "HEAD");
  const adminIndex = join(admin, "index");
  const recent = (path: string) => ({
    reason: "recent-activity",
    next: recentActivityNext(retry, path, adminIndex),
  });
  // Fail-closed fast path: a recent checkout root or readable regular admin/index
  // guarantees recent-activity without walking subdirectories. Missing, unreadable,
  // non-regular (e.g. symlink/dir/special), or aged entries fall through to the full walk.
  if (clock() >= deadline) return incomplete;
  if (!insideExcluded(target, excluded)) {
    const targetStat = statMtime(target, options.treeLstat);
    if (
      targetStat !== undefined &&
      ownedWritableDir(targetStat, euid) &&
      targetStat.mtimeMs > cutoff
    )
      return recent(target);
  }
  if (!insideExcluded(admin, excluded) && !insideExcluded(adminIndex, excluded)) {
    const indexStat = statMtime(adminIndex, options.treeLstat);
    if (
      indexStat !== undefined &&
      isReadableRegularFile(indexStat, euid) &&
      indexStat.mtimeMs > cutoff
    ) {
      const adminStat = statMtime(admin, options.treeLstat);
      if (adminStat !== undefined && ownedWritableDir(adminStat, euid)) {
        if (adminStat.mtimeMs > cutoff) {
          const headStat = statMtime(adminHead, options.treeLstat);
          if (
            headStat !== undefined &&
            isReadableRegularFile(headStat, euid) &&
            headStat.mtimeMs > cutoff
          )
            return recent(adminHead);
        }
        return recent(adminIndex);
      }
    }
  }
  const stack = [target, admin];
  // A reflog rewrite can refresh these three mtimes. Keep walking so every
  // other visited path must pass its existing mtime check before reading it.
  let possibleRewrite: string | undefined;
  const checkMtime = (path: string, stat: TreeStat) => {
    if (!(stat.mtimeMs > cutoff)) return undefined;
    if (path === admin) {
      const targetStat = statMtime(target, options.treeLstat);
      if (targetStat !== undefined && targetStat.mtimeMs > cutoff) return recent(target);
    }
    if (path === admin || path === adminLogs || path === headLog) {
      if (possibleRewrite === undefined || path === headLog || possibleRewrite === admin)
        possibleRewrite = path;
      return undefined;
    }
    if (path === adminIndex && possibleRewrite === admin) {
      const headStat = statMtime(adminHead, options.treeLstat);
      if (headStat !== undefined && headStat.mtimeMs > cutoff) return recent(adminHead);
    }
    return recent(path);
  };
  while (stack.length) {
    if (clock() >= deadline) return incomplete;
    const path = stack.pop();
    if (path === undefined) return incomplete;
    if (insideExcluded(path, excluded)) continue;
    const stat = readTreeStat(path, options.treeLstat);
    const rootActivity = checkMtime(path, stat);
    if (rootActivity !== undefined) return rootActivity;
    if (path === headLog && stat.isDir && possibleRewrite !== undefined) return recent(headLog);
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
        const childActivity = checkMtime(child, childStat);
        if (childActivity !== undefined) return childActivity;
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
  if (possibleRewrite !== undefined) {
    if (possibleRewrite !== headLog) return recent(possibleRewrite);
    const idle = headReflogIsIdle(admin, cutoff, () => clock() >= deadline);
    if (clock() >= deadline) return incomplete;
    if (!idle) return recent(headLog);
  }
  return undefined;
});
