import { readdirSync, readFileSync, readSync } from "node:fs";

import { containerMounts, runtimeSockets } from "./containers.ts";
import { runtimeProgram } from "./git-program.ts";
import { scanTool } from "./git.ts";
import { canonicalPath, linuxPaths } from "./linux-process.ts";
import { nestedMount, parseMounts, withLinuxProcessEvidence, type Match } from "./mounts.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { procWitnessScope, StalledWitnessError } from "./stall-witness.ts";
import {
  closeInherited,
  superviseProcessResult,
  type Descriptors,
  type SuperviseResult,
} from "./supervise-process.ts";
import { validMountRules, type ContainerMountRule } from "./user-config.ts";
export { linuxPaths };
export const minProcessScanBudgetMs = 3000;
export const maxProcessScanBudgetMs = 10_000;

export function processScanBudgetMs(procCount: number, targetCount: number): number {
  const procs = Number.isFinite(procCount) ? Math.max(0, Math.floor(procCount)) : 0;
  const targets = Number.isFinite(targetCount) ? Math.max(0, Math.floor(targetCount)) : 0;
  return Math.min(
    maxProcessScanBudgetMs,
    Math.max(minProcessScanBudgetMs, 3000 + procs * 3 + Math.ceil(targets * 0.5)),
  );
}

export function resolveScanBudget(
  baseBudgetMs: number,
  deadlineMs: number | undefined,
  now: number,
): { readonly effectiveBudgetMs: number; readonly retryBudgetMs: number } | undefined {
  let effectiveBudgetMs = baseBudgetMs;
  if (deadlineMs !== undefined && !Number.isNaN(deadlineMs)) {
    const remainingMs = Math.floor(deadlineMs - now);
    if (remainingMs <= 0) return undefined;
    effectiveBudgetMs = Math.min(baseBudgetMs, remainingMs);
  }
  return { effectiveBudgetMs, retryBudgetMs: Math.floor(effectiveBudgetMs * 0.6) };
}

const maxRetrySuffixBytes = 48;

export function prepareScanRequestBuffer(request: {
  readonly allow: string[] | null;
  readonly admins: (string | null)[];
  readonly sockets: string[];
  readonly rules: readonly ContainerMountRule[];
  readonly visibility: LinuxProcessVisibility;
  readonly targets: string[];
}): { readonly buffer: Buffer; readonly prefixLength: number } {
  const prefix = JSON.stringify(request).slice(0, -1);
  const prefixLength = Buffer.byteLength(prefix, "utf8");
  const buffer = Buffer.alloc(prefixLength + maxRetrySuffixBytes);
  buffer.write(prefix, 0, prefixLength);
  return { buffer, prefixLength };
}

export function finalizeScanRequestBuffer(
  prepared: { readonly buffer: Buffer; readonly prefixLength: number },
  retryBudgetMs: number,
): Buffer {
  const suffix = ',"retryBudgetMs":' + String(retryBudgetMs) + "}";
  const suffixLength = Buffer.byteLength(suffix, "utf8");
  prepared.buffer.write(suffix, prepared.prefixLength, suffixLength);
  return prepared.buffer.subarray(0, prepared.prefixLength + suffixLength);
}

export function countProcEntries(list?: (path: string) => string[]): number {
  if (process.platform !== "linux" && list === undefined) return 0;
  try {
    let count = 0;
    const entries = list === undefined ? readdirSync("/proc") : list("/proc");
    for (const entry of entries) {
      if (/^\d+$/u.test(entry)) count++;
    }
    return count;
  } catch {
    return 0;
  }
}
export type LinuxProcessVisibility = "strict" | "same-uid-visible";
export interface View {
  paths: string[];
  complete: boolean;
  partial?: boolean;
  partialReason?: string;
  failure?: string;
  containerWarning?: "container mounts not inspected";
  match?: (target: string, allow?: string[], admin?: string) => Match;
}
// Static ASCII tag for Match.uncertain so seal/discard guidance never echoes raw
// paths, process names, or error strings into next commands.
export function uncertainTag(match: Match): string {
  if (
    match.uncertain === "unreadable same-UID process" ||
    (match.linuxProcessEvidence?.sameUidDenied ?? 0) > 0
  )
    return "uncertain:unreadable-same-uid-process";
  if (match.uncertain === "container runtime inspection failed")
    return "uncertain:container-inspection-failed";
  if (match.exposed) return "uncertain:mount-exposure";
  return "uncertain";
}
function macTool([name, ...args]: string[], timeout: number) {
  if (name !== "/bin/ps" && name !== "/usr/sbin/lsof") throw new Error("Unknown scanner");
  return scanTool(name, args, timeout);
}
export function macPaths(run: typeof macTool = macTool, inspector?: number): View {
  const ps = run(["/bin/ps", "-A", "-o", "pid="], 5000);
  const excluded = inspector === undefined ? [process.pid] : [process.pid, inspector];
  const { output } = run(
    ["/usr/sbin/lsof", "-nP", "-w", "-F0pn", "-p", "^" + excluded.join(",^")],
    5000,
  );
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const field of output.split(/\0\n?/u)) {
    if (field.startsWith("n/")) paths.push(field.slice(1));
    if (/^p\d+$/u.test(field)) seen.add(field.slice(1));
  }
  const pids = ps.output.trim().split(/\s+/u);
  return {
    paths,
    complete:
      paths.length > 0 &&
      !output.includes("Permission denied") &&
      pids.every(
        (pid) => pid === String(ps.pid) || excluded.includes(Number(pid)) || seen.has(pid),
      ),
  };
}

type Scan = Omit<View, "match" | "failure"> & { matches?: (Match | null)[] };

// Match inside the same deadline as the scan. Matching can access the
// filesystem too, for example to check a directory ACL.
export async function scanBatch(
  targets: string[],
  allow: string[] | undefined,
  inspector: number,
  admins: (string | undefined)[],
  sockets: string[],
  readPaths = linuxPaths,
  rules: readonly ContainerMountRule[] = [],
  visibility: LinuxProcessVisibility = "strict",
  retryBudgetMs?: number,
): Promise<Scan> {
  if (process.platform !== "linux")
    return { paths: macPaths(undefined, inspector).paths, complete: false };
  // Check mountpoints before following any procfs links or runtime bind sources.
  const table = parseMounts(readFileSync("/proc/self/mountinfo", "latin1"));
  const bytes = (path: string) => Buffer.from(path).toString("latin1");
  const canonCache = new Map<string, string | symbol | undefined | null>();
  const canonPaths = new Map<string, string>();
  const cachedCanonical = (path: string): string => {
    let resolved = canonPaths.get(path);
    if (resolved === undefined) {
      resolved = canonicalPath(path, canonCache);
      canonPaths.set(path, resolved);
    }
    return resolved;
  };
  let containerFailure: string | undefined;
  const inspection = { absent: false };
  const containerQuery =
    targets.length > 0 && sockets.length > 0
      ? containerMounts(
          sockets,
          () => {
            inspection.absent = true;
          },
          rules,
        ).catch((error: unknown) => {
          containerFailure = error instanceof Error ? error.message : String(error);
          return undefined;
        })
      : undefined;
  const nested = targets.map((path, i) => {
    const admin = admins[i];
    return (
      nestedMount(table, bytes(path), admin === undefined ? undefined : bytes(admin)) ??
      nestedMount(
        table,
        cachedCanonical(path),
        admin === undefined ? undefined : cachedCanonical(admin),
      )
    );
  });
  const matches = nested.map((point): Match | null =>
    point === undefined ? null : { nested: point, active: false, exposed: true, uncertain: point },
  );
  if (matches.every(Boolean) && matches.length) return { paths: [], complete: false, matches };
  const overlaps =
    containerQuery !== undefined
      ? await containerQuery
      : await containerMounts(
          sockets,
          () => {
            inspection.absent = true;
          },
          rules,
        ).catch((error: unknown) => {
          containerFailure = error instanceof Error ? error.message : String(error);
          return undefined;
        });
  const scanOptions: Parameters<typeof linuxPaths>[2] =
    visibility === "strict"
      ? retryBudgetMs === undefined
        ? undefined
        : { retryBudgetMs }
      : {
          visibility,
          containerInspectionComplete: overlaps !== undefined && !inspection.absent,
          ...(retryBudgetMs === undefined ? {} : { retryBudgetMs }),
        };
  const view =
    scanOptions === undefined
      ? readPaths(undefined, inspector)
      : readPaths(undefined, inspector, scanOptions);
  const toCanonical = (path: string) => Buffer.from(cachedCanonical(path), "latin1").toString();
  for (const [i, path] of targets.entries()) {
    if (matches[i]) continue;
    try {
      const admin = admins[i];
      const result = view.match?.(path, allow, admin);
      if (result?.nested !== undefined || result?.active === true) matches[i] = result;
      else if (overlaps === undefined)
        matches[i] = {
          active: false,
          exposed: true,
          uncertain: containerFailure ?? "container runtime inspection failed",
        };
      else {
        const containerMounts = overlaps.matches([
          path,
          toCanonical(path),
          ...(admin === undefined ? [] : [admin, toCanonical(admin)]),
        ]);
        matches[i] = containerMounts.length
          ? { active: false, exposed: true, container: true, containerMounts }
          : (result ?? null);
      }
      const verdict = matches[i];
      if (verdict && verdict !== result && result?.linuxProcessEvidence)
        matches[i] = withLinuxProcessEvidence(verdict, result.linuxProcessEvidence);
    } catch {
      matches[i] = null;
    }
  }
  return {
    paths: [],
    ...(inspection.absent ? { containerWarning: "container mounts not inspected" as const } : {}),
    complete: overlaps !== undefined && view.complete,
    partial: overlaps === undefined || (view.partial ?? !view.complete),
    ...(view.partialReason === undefined ? {} : { partialReason: view.partialReason }),
    matches,
  };
}

export const scanFlag = "--worktree-process-scan";

const maxScanStdinBytes = 16 * 1024 * 1024;
const scanStdinChunkBytes = 64 * 1024;
const scanStdinKeys = new Set([
  "allow",
  "admins",
  "sockets",
  "rules",
  "visibility",
  "targets",
  "retryBudgetMs",
]);

function readBoundedStdin(): string {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total <= maxScanStdinBytes) {
      const remaining = maxScanStdinBytes + 1 - total;
      const chunk = Buffer.alloc(Math.min(scanStdinChunkBytes, remaining));
      const count = readSync(0, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (total > maxScanStdinBytes) throw new SyntaxError("Process scan stdin exceeds limit");
      chunks.push(count === chunk.length ? chunk : chunk.subarray(0, count));
    }
  } catch (error) {
    if (error instanceof SyntaxError) throw error;
    throw new SyntaxError("Invalid process scan stdin");
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function isScanPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0");
}
function isScanAdmins(value: unknown): value is (string | null)[] {
  return Array.isArray(value) && value.every((item: unknown) => item === null || isScanPath(item));
}
function isScanSockets(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isScanPath);
}
function isScanAllow(value: unknown): value is string[] | null | undefined {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) &&
      value.every(
        (item: unknown) => typeof item === "string" && item.length > 0 && !item.includes("\0"),
      ))
  );
}

export function writeProcessScan(
  args: string[],
  descriptors?: Descriptors,
  readStdin?: () => string,
): Promise<void> {
  closeInherited(descriptors);
  let targets: string[];
  let allow: string[] | undefined;
  let admins: (string | undefined)[];
  let sockets: string[];
  let rules: readonly ContainerMountRule[] | undefined;
  let visibility: LinuxProcessVisibility = "strict";
  let retryBudgetMs: number | undefined;
  if (args[0] === "--stdin") {
    if (args.length !== 1) throw new SyntaxError("Invalid process scan arguments");
    let raw: string;
    if (readStdin === undefined) {
      raw = readBoundedStdin();
    } else {
      try {
        raw = readStdin();
      } catch {
        throw new SyntaxError("Invalid process scan stdin");
      }
      if (Buffer.byteLength(raw, "utf8") > maxScanStdinBytes)
        throw new SyntaxError("Process scan stdin exceeds limit");
    }
    const payload: unknown = JSON.parse(raw);
    if (typeof payload !== "object" || payload === null || Array.isArray(payload))
      throw new SyntaxError("Invalid process scan arguments");
    const request = payload as Record<string, unknown>;
    for (const key of Object.keys(request)) {
      if (!scanStdinKeys.has(key)) throw new SyntaxError("Invalid process scan arguments");
    }
    if (!Array.isArray(request.targets) || !request.targets.every(isScanPath))
      throw new SyntaxError("Invalid process scan arguments");
    targets = request.targets;
    if (!isScanAllow(request.allow)) throw new SyntaxError("Invalid process scan arguments");
    allow = request.allow ?? undefined;
    if (request.admins === undefined) {
      admins = [];
    } else {
      if (
        !isScanAdmins(request.admins) ||
        (request.admins.length > 0 && request.admins.length !== targets.length)
      )
        throw new SyntaxError("Invalid mount paths");
      admins = request.admins.map((item) => item ?? undefined);
    }
    if (request.sockets === undefined) {
      sockets = runtimeSockets(process.env);
    } else {
      if (!isScanSockets(request.sockets)) throw new SyntaxError("Invalid mount paths");
      sockets = request.sockets;
    }
    if (request.rules !== undefined) {
      if (!validMountRules(request.rules)) throw new SyntaxError("Invalid mount paths");
      rules = request.rules;
    }
    if (request.visibility !== undefined) {
      if (request.visibility !== "strict" && request.visibility !== "same-uid-visible")
        throw new SyntaxError("Invalid mount paths");
      visibility = request.visibility;
    }
    if (request.retryBudgetMs !== undefined) {
      if (
        typeof request.retryBudgetMs !== "number" ||
        !Number.isFinite(request.retryBudgetMs) ||
        request.retryBudgetMs < 0
      )
        throw new SyntaxError("Invalid process scan arguments");
      retryBudgetMs = request.retryBudgetMs;
    }
  } else {
    const [encoded, ...rawTargets] = args;
    const metadata: unknown =
      rawTargets[0] === "--mounts"
        ? JSON.parse(rawTargets.splice(0, 2)[1] ?? "")
        : [[], runtimeSockets(process.env)];
    if (
      !Array.isArray(metadata) ||
      (metadata.length !== 2 && metadata.length !== 3 && metadata.length !== 4) ||
      (metadata.length >= 3 && !validMountRules(metadata[2])) ||
      (metadata.length === 4 && metadata[3] !== "same-uid-visible") ||
      !isScanAdmins(metadata[0]) ||
      !isScanSockets(metadata[1]) ||
      (metadata[0].length > 0 && metadata[0].length !== rawTargets.length)
    )
      throw new SyntaxError("Invalid mount paths");
    admins = metadata[0].map((item) => item ?? undefined);
    sockets = metadata[1];
    const parsedAllow: unknown = JSON.parse(encoded ?? "");
    if (!isScanAllow(parsedAllow) || rawTargets.some((path) => !isScanPath(path)))
      throw new SyntaxError("Invalid process scan arguments");
    targets = rawTargets;
    allow = parsedAllow ?? undefined;
    rules = metadata[2] as ContainerMountRule[] | undefined;
    visibility = metadata[3] === "same-uid-visible" ? "same-uid-visible" : "strict";
  }
  // Ignore the caller's own references, as when it ran the scan in-process.
  return scanBatch(
    targets,
    allow,
    process.ppid,
    admins,
    sockets,
    undefined,
    rules,
    visibility,
    retryBudgetMs,
  ).then((view) => {
    process.stdout.write(JSON.stringify(view));
  });
}

const nodeWorker = `
  import(process.argv[1]).then(({writeProcessScan}) => writeProcessScan(process.argv.slice(2)));
`;
async function batch(
  targets: string[],
  admins: (string | null)[],
  allow?: string[],
  witness?: StallWitnessProvider,
  containersConfig?: "default" | "none",
  rules: readonly ContainerMountRule[] = [],
  visibility: LinuxProcessVisibility = "strict",
  deadlineMs?: number,
  monotonic: () => number = () => performance.now(),
): Promise<View> {
  const startedAt = monotonic();
  const procCount = countProcEntries();
  const baseBudgetMs = processScanBudgetMs(procCount, targets.length);
  const initial = resolveScanBudget(baseBudgetMs, deadlineMs, startedAt);
  if (initial === undefined) {
    return {
      paths: [],
      complete: false,
      failure:
        "Process scan exceeded 0 ms (elapsed=0ms, procs=" +
        String(procCount) +
        ", targets=" +
        String(targets.length) +
        ")",
    };
  }
  const sockets: string[] = containersConfig === "none" ? [] : runtimeSockets(process.env);
  const prepared = prepareScanRequestBuffer({
    allow: allow ?? null,
    admins,
    sockets,
    rules,
    visibility,
    targets,
  });
  const afterPrepare = resolveScanBudget(baseBudgetMs, deadlineMs, monotonic());
  if (afterPrepare === undefined) {
    const elapsedMs = Math.max(0, Math.round(monotonic() - startedAt));
    return {
      paths: [],
      complete: false,
      failure:
        "Process scan exceeded 0 ms (elapsed=" +
        String(elapsedMs) +
        "ms, procs=" +
        String(procCount) +
        ", targets=" +
        String(targets.length) +
        ")",
    };
  }
  // Native builds re-enter their CLI. Node can load the worker module directly.
  const args =
    process.argv[0] === "scriptc"
      ? [scanFlag, "--stdin"]
      : ["-e", nodeWorker, "--", import.meta.url, "--stdin"];
  let effectiveBudgetMs = afterPrepare.effectiveBudgetMs;
  let result: SuperviseResult;
  try {
    const launch = (): Promise<SuperviseResult> => {
      const current = resolveScanBudget(baseBudgetMs, deadlineMs, monotonic());
      if (current === undefined) {
        effectiveBudgetMs = 0;
        return Promise.resolve({ ok: false, kind: "timeout" });
      }
      effectiveBudgetMs = current.effectiveBudgetMs;
      const input = finalizeScanRequestBuffer(prepared, current.retryBudgetMs);
      return superviseProcessResult(runtimeProgram(), args, effectiveBudgetMs, undefined, {
        input,
        keepLockEnv: true,
      });
    };
    result = await (witness === undefined
      ? launch()
      : witness.wrapHelper(procWitnessScope, launch));
  } catch (error) {
    if (error instanceof StalledWitnessError) {
      const elapsedMs = Math.max(0, Math.round(monotonic() - startedAt));
      return {
        paths: [],
        complete: false,
        failure:
          "Process scan blocked by stalled witness (elapsed=" +
          String(elapsedMs) +
          "ms, budget=" +
          String(effectiveBudgetMs) +
          "ms, procs=" +
          String(procCount) +
          ", targets=" +
          String(targets.length) +
          ")",
      };
    }
    throw error;
  }
  const elapsedMs = Math.max(0, Math.round(monotonic() - startedAt));
  if (!result.ok) {
    if (result.kind === "blocked")
      return {
        paths: [],
        complete: false,
        failure:
          "Process scan blocked by stalled witness (elapsed=" +
          String(elapsedMs) +
          "ms, budget=" +
          String(effectiveBudgetMs) +
          "ms, procs=" +
          String(procCount) +
          ", targets=" +
          String(targets.length) +
          ")",
      };
    if (result.kind === "timeout")
      return {
        paths: [],
        complete: false,
        failure:
          "Process scan exceeded " +
          String(effectiveBudgetMs) +
          " ms (elapsed=" +
          String(elapsedMs) +
          "ms, procs=" +
          String(procCount) +
          ", targets=" +
          String(targets.length) +
          ")",
      };
    return {
      paths: [],
      complete: false,
      failure:
        "Process scan failed (elapsed=" +
        String(elapsedMs) +
        "ms, budget=" +
        String(effectiveBudgetMs) +
        "ms, procs=" +
        String(procCount) +
        ", targets=" +
        String(targets.length) +
        ")",
    };
  }
  return restoreScan(targets, JSON.parse(result.output.toString()) as Scan);
}

export function restoreScan(targets: string[], { matches, ...view }: Scan): View {
  const resultView: View = {
    paths: view.paths,
    complete: view.complete,
    ...(view.partial === undefined ? {} : { partial: view.partial }),
    ...(view.partialReason === undefined ? {} : { partialReason: view.partialReason }),
    ...(view.containerWarning === undefined ? {} : { containerWarning: view.containerWarning }),
  };
  if (!matches) return resultView;
  const results = new Map(targets.map((target, i) => [target, matches[i]]));
  resultView.match = (target) => {
    const result = results.get(target);
    if (!result) throw new Error("Missing process result");
    return result;
  };
  return resultView;
}

type Candidates = { admin?: string | undefined; target: string | undefined }[];
export function processObservation(
  source?: () => string[] | View,
  witness?: StallWitnessProvider,
  containersConfig?: "default" | "none",
  rules: readonly ContainerMountRule[] = [],
  visibility: LinuxProcessVisibility = "strict",
  deadlineMs?: number,
  monotonic: () => number = () => performance.now(),
): (candidates: Candidates, allow?: string[]) => Promise<View> {
  let result: Promise<View> | undefined;
  async function collect(candidates: Candidates, allow?: string[]): Promise<View> {
    try {
      if (!source)
        return await batch(
          candidates.flatMap(({ target }) => (target === undefined ? [] : [target])),
          candidates.flatMap(({ target, admin }) => (target === undefined ? [] : [admin ?? null])),
          allow,
          witness,
          containersConfig,
          rules,
          visibility,
          deadlineMs,
          monotonic,
        );
      const view = source();
      return Array.isArray(view) ? { paths: view, complete: true } : view;
    } catch {
      return { paths: [], complete: false };
    }
  }
  return (candidates: Candidates, allow?: string[]) => {
    result ??= collect(candidates, allow);
    return result;
  };
}
