import { runtimeProgram } from "./git-program.ts";
import { darwinTables, type Table } from "./mounts.ts";
import type { View } from "./observation.ts";
import type { StallWitnessProvider } from "./platform.ts";
import type { SnapshotProvider } from "./process-mount.ts";
import { procWitnessScope } from "./stall-witness.ts";
import { superviseProcess } from "./supervise-process.ts";

declare function __srDarwinArm64(): number;
declare function __srDarwinInspect(
  mode: number,
  target: Buffer,
  admin: Buffer,
  output: Buffer,
): number;

export function nativeDarwin(): boolean {
  return process.platform === "darwin" && process.argv[0] === "scriptc" && __srDarwinArm64() === 1;
}

export function darwinBudget(deadline: number, now: number, cap: number): number {
  const left = Math.floor(deadline - now);
  return left > 0 ? Math.min(cap, left) : 0;
}

export const darwinFlag = "--worktree-darwin-inspect";
const visibility = "same-uid-visible";

// The internal worker returns the nine little-endian words and two SHA-256 fingerprints from inspect_pair.
// Keep all paths and process identities out of the response.
export function writeDarwinInspection(args: string[]): void {
  const [scope, target, admin, phase] = args;
  const bytes = Buffer.alloc(100);
  if (
    !nativeDarwin() ||
    args.length !== 4 ||
    (phase !== "scan" && phase !== "seal" && phase !== "post") ||
    scope !== visibility ||
    target === undefined ||
    target === "" ||
    admin === undefined ||
    admin === "" ||
    __srDarwinInspect(
      phase === "scan" ? 0 : phase === "seal" ? 1 : 2,
      Buffer.from(target + "\0"),
      Buffer.from(admin + "\0"),
      bytes,
    ) !== 1
  ) {
    process.exitCode = 1;
    return;
  }
  process.stdout.write(bytes.toString("hex"));
}

const mounts = [
  "unknown",
  "sample",
  "changed",
  "nested",
  "unsupported",
  "limited",
  "expired",
] as const;
const processes = [
  "failed",
  "sample",
  "excluded-paths",
  "active",
  "capped",
  "timed-out",
  "changed",
] as const;
export interface DarwinInspection extends DarwinReport {
  readonly table: string;
  readonly anchors: string;
}
export interface DarwinReport {
  readonly visibility: typeof visibility;
  readonly mount: (typeof mounts)[number];
  readonly processStatus: (typeof processes)[number];
  readonly sameUid: number;
  readonly otherUid: number;
  readonly deniedIdentity: number;
  readonly exited: number;
  readonly deniedPath: number;
  readonly cwd: number;
  readonly vnode: number;
}

export function decodeDarwinInspection(reply: string): DarwinInspection | undefined {
  if (!/^[0-9a-f]{200}$/u.test(reply)) return undefined;
  const bytes = Buffer.from(reply, "hex");
  const mount = mounts[bytes.readUInt32LE(0)];
  const processStatus = processes[bytes.readUInt32LE(4)];
  if (mount === undefined || processStatus === undefined) return undefined;
  const evidence: DarwinInspection = {
    table: reply.slice(72, 136),
    anchors: reply.slice(136),
    visibility,
    mount,
    processStatus,
    sameUid: bytes.readUInt32LE(8),
    otherUid: bytes.readUInt32LE(12),
    deniedIdentity: bytes.readUInt32LE(16),
    exited: bytes.readUInt32LE(20),
    deniedPath: bytes.readUInt32LE(24),
    cwd: bytes.readUInt32LE(28),
    vnode: bytes.readUInt32LE(32),
  };
  if (processStatus === "sample" || processStatus === "excluded-paths") {
    if (
      !evidence.sameUid ||
      evidence.exited ||
      evidence.cwd !== 2 * evidence.sameUid ||
      (processStatus === "excluded-paths") !== evidence.deniedPath > 0
    )
      return undefined;
  }
  return evidence;
}

// One checkout per bounded helper. A scoped sample alone cannot authorize
// retirement. The seal also needs a comparison across separate inspections.
export async function inspectDarwin(
  witness: StallWitnessProvider,
  scope: "strict" | "same-uid-visible",
  target: string,
  admin: string | undefined,
  phase: "scan" | "seal" | "post" = "scan",
  remaining: () => number = () => 2000,
): Promise<DarwinInspection | undefined> {
  if (!nativeDarwin() || scope !== visibility || admin === undefined || admin === "")
    return undefined;
  try {
    const output = await witness.wrapHelper(procWitnessScope, () =>
      superviseProcess(
        runtimeProgram(),
        [darwinFlag, scope, target, admin, phase],
        remaining(),
        true,
        {
          rejectStderr: true,
        },
      ),
    );
    return output === undefined ? undefined : decodeDarwinInspection(output.toString("utf8"));
  } catch {
    return undefined;
  }
}

// One immutable checkout pair per run. A fresh scan cannot replace a
// preflight baseline, even after admission or release.
export function createDarwinProvider(options: {
  witness: StallWitnessProvider;
  monotonic: () => number;
  reportDarwin?: (sample: DarwinInspection) => void;
}): SnapshotProvider {
  let baseline: Table | undefined;
  const failed: View = {
    paths: [],
    complete: false,
    partial: true,
    failure: "Cannot verify visible processes and startup APFS mounts.",
  };
  const diffDetailed: SnapshotProvider["diffDetailed"] = (before, after, paths, mode) => {
    const a = darwinTables.get(before),
      b = darwinTables.get(after);
    if (
      a &&
      b &&
      a.target === paths.target &&
      a.admin === paths.admin &&
      a.target === b.target &&
      a.admin === b.admin &&
      a.table === b.table &&
      (mode === "post-git" || a.anchors === b.anchors)
    )
      return { status: "unchanged" };
    return { status: "mount-changed", detail: "APFS table or checkout identity changed" };
  };
  async function sample(
    target: string,
    admin: string,
    phase: "scan" | "seal" | "post",
    deadlineMs = options.monotonic() + 2000,
  ) {
    const remaining = () => darwinBudget(deadlineMs, options.monotonic(), 2000);
    if (!remaining()) return undefined;
    const e = await inspectDarwin(options.witness, visibility, target, admin, phase, remaining);
    if (e && phase === "scan") options.reportDarwin?.(e);
    if (
      !remaining() ||
      !e ||
      e.mount !== "sample" ||
      /^0+$/u.test(e.table) ||
      (phase !== "post" && /^0+$/u.test(e.anchors))
    )
      return undefined;
    const snapshot: Table = [];
    darwinTables.set(snapshot, { target, admin, table: e.table, anchors: e.anchors });
    return { snapshot, e };
  }
  return {
    diffDetailed,
    launchWitness: options.witness,
    readMountSnapshot() {
      throw new Error("Use a supervised APFS inspection.");
    },
    async readAnchored(post, deadlineMs) {
      const pair = baseline && darwinTables.get(baseline);
      const current =
        pair && (await sample(pair.target, pair.admin, post ? "post" : "seal", deadlineMs));
      if (!current) throw new Error("Cannot verify APFS mounts.");
      return current.snapshot;
    },
    diffMountSnapshot(before, after, paths) {
      const [target, admin] = paths;
      return target !== undefined &&
        admin !== undefined &&
        diffDetailed(before, after, { target, admin }).status === "unchanged"
        ? "unchanged"
        : "mount-changed";
    },
    checkNestedMounts(table, target, admin) {
      const pair = darwinTables.get(table);
      return pair?.target === target && pair.admin === admin ? undefined : target;
    },
    scanBatch: () => Promise.resolve(failed),
    async scanBatchWithSnapshot(candidates, _allowlist, scanOptions) {
      const pairs = candidates.filter((c) => c.admin !== undefined);
      const target = pairs[0]?.target,
        admin = pairs[0]?.admin;
      const failure = (): { view: View; observedAt: number; mountTable: Table | undefined } => ({
        view: failed,
        observedAt: options.monotonic(),
        mountTable: undefined,
      });
      if (pairs.length !== 1 || target === undefined || admin === undefined) return failure();
      const result = await sample(target, admin, "scan", scanOptions?.deadlineMs);
      if (!result) return failure();
      const { snapshot, e } = result;
      if (baseline && diffDetailed(baseline, snapshot, { target, admin }).status !== "unchanged")
        return failure();
      const active = e.processStatus === "active";
      if (!active && e.processStatus !== "sample" && e.processStatus !== "excluded-paths")
        return failure();
      baseline ??= snapshot;
      return {
        view: {
          paths: [],
          complete: false,
          partial: false,
          match: (path, _allow, dir) => ({
            active,
            exposed: false,
            ...(target === path && admin === dir ? {} : { uncertain: "Unverified checkout" }),
          }),
        },
        observedAt: options.monotonic(),
        mountTable: snapshot,
      };
    },
  };
}
