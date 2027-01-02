import { readFileSync } from "node:fs";

import { containerMounts, runtimeSockets } from "./containers.ts";
import { runtimeProgram } from "./git-program.ts";
import { scanTool } from "./git.ts";
import { canonicalPath, linuxPaths } from "./linux-process.ts";
import { nestedMount, parseMounts, withLinuxProcessEvidence, type Match } from "./mounts.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { procWitnessScope, StalledWitnessError } from "./stall-witness.ts";
import { closeInherited, superviseProcess, type Descriptors } from "./supervise-process.ts";
import { validMountRules, type ContainerMountRule } from "./user-config.ts";
export { linuxPaths };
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
): Promise<Scan> {
  if (process.platform !== "linux")
    return { paths: macPaths(undefined, inspector).paths, complete: false };
  // Check mountpoints before following any procfs links or runtime bind sources.
  const table = parseMounts(readFileSync("/proc/self/mountinfo", "latin1"));
  const bytes = (path: string) => Buffer.from(path).toString("latin1");
  const nested = targets.map((path, i) => {
    const admin = admins[i];
    return (
      nestedMount(table, bytes(path), admin === undefined ? undefined : bytes(admin)) ??
      nestedMount(
        table,
        canonicalPath(path),
        admin === undefined ? undefined : canonicalPath(admin),
      )
    );
  });
  const matches = nested.map((point): Match | null =>
    point === undefined ? null : { nested: point, active: false, exposed: true, uncertain: point },
  );
  if (matches.every(Boolean) && matches.length) return { paths: [], complete: false, matches };
  let containerFailure: string | undefined;
  const inspection = { absent: false };
  const overlaps = await containerMounts(
    sockets,
    () => {
      inspection.absent = true;
    },
    rules,
  ).catch((error: unknown) => {
    containerFailure = error instanceof Error ? error.message : String(error);
    return undefined;
  });
  const view =
    visibility === "strict"
      ? readPaths(undefined, inspector)
      : readPaths(undefined, inspector, {
          visibility,
          containerInspectionComplete: overlaps !== undefined && !inspection.absent,
        });
  const toCanonical = (path: string) => Buffer.from(canonicalPath(path), "latin1").toString();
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
export function writeProcessScan(args: string[], descriptors?: Descriptors): Promise<void> {
  closeInherited(descriptors);
  const [encoded, ...targets] = args;
  const metadata: unknown =
    targets[0] === "--mounts"
      ? JSON.parse(targets.splice(0, 2)[1] ?? "")
      : [[], runtimeSockets(process.env)];
  const isPath = (value: unknown): value is string =>
    typeof value === "string" && value.startsWith("/");
  const isAdmins = (value: unknown): value is (string | null)[] =>
    Array.isArray(value) && value.every((item: unknown) => item === null || isPath(item));
  const isSockets = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(isPath);
  if (
    !Array.isArray(metadata) ||
    (metadata.length !== 2 && metadata.length !== 3 && metadata.length !== 4) ||
    (metadata.length >= 3 && !validMountRules(metadata[2])) ||
    (metadata.length === 4 && metadata[3] !== "same-uid-visible") ||
    !isAdmins(metadata[0]) ||
    !isSockets(metadata[1]) ||
    (metadata[0].length > 0 && metadata[0].length !== targets.length)
  )
    throw new SyntaxError("Invalid mount paths");
  const admins = metadata[0].map((item) => item ?? undefined),
    sockets = metadata[1];
  const allow: unknown = JSON.parse(encoded ?? "");
  if (
    (allow !== null &&
      (!Array.isArray(allow) ||
        !allow.every((item: unknown) => typeof item === "string" && item.length > 0))) ||
    targets.some((path) => !path.startsWith("/"))
  )
    throw new SyntaxError("Invalid process scan arguments");
  // Ignore the caller's own references, as when it ran the scan in-process.
  return scanBatch(
    targets,
    allow ?? undefined,
    process.ppid,
    admins,
    sockets,
    undefined,
    metadata[2] as ContainerMountRule[] | undefined,
    metadata[3] === "same-uid-visible" ? "same-uid-visible" : "strict",
  ).then((view) => {
    process.stdout.write(JSON.stringify(view));
  });
}

const nodeWorker = `
  import(process.argv[1]).then(({writeProcessScan}) => writeProcessScan(process.argv.slice(2)));
`;
const deadline = 2000;
async function batch(
  targets: string[],
  admins: (string | null)[],
  allow?: string[],
  witness?: StallWitnessProvider,
  containersConfig?: "default" | "none",
  rules: readonly ContainerMountRule[] = [],
  visibility: LinuxProcessVisibility = "strict",
): Promise<View> {
  const sockets: string[] = containersConfig === "none" ? [] : runtimeSockets(process.env);
  const mountsPayload: readonly [
    readonly (string | null)[],
    readonly string[],
    readonly ContainerMountRule[],
  ] = [admins, sockets, rules];
  const data = [
    JSON.stringify(allow ?? null),
    "--mounts",
    visibility === "strict"
      ? JSON.stringify(mountsPayload)
      : JSON.stringify([admins, sockets, rules, visibility] as const),
    ...targets,
  ];
  // Native builds re-enter their CLI. Node can load the worker module directly.
  const args =
    process.argv[0] === "scriptc"
      ? [scanFlag, ...data]
      : ["-e", nodeWorker, "--", import.meta.url, ...data];
  let output: Buffer | undefined;
  try {
    const launch = () =>
      superviseProcess(runtimeProgram(), args, deadline, undefined, { keepLockEnv: true });
    output = await (witness === undefined
      ? launch()
      : witness.wrapHelper(procWitnessScope, launch));
  } catch (error) {
    if (error instanceof StalledWitnessError)
      return {
        paths: [],
        complete: false,
        failure: "Process scan blocked by stalled witness (" + error.diagnostic + ")",
      };
    throw error;
  }
  if (!output)
    return {
      paths: [],
      complete: false,
      failure: "Process scan failed or exceeded " + deadline + " ms",
    };
  return restoreScan(targets, JSON.parse(output.toString()) as Scan);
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
