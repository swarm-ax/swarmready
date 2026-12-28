import { runtimeProgram } from "./git-program.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { procWitnessScope } from "./stall-witness.ts";
import { superviseProcess } from "./supervise-process.ts";

declare function __srDarwinArm64(): number;
declare function __srDarwinInspect(target: Buffer, admin: Buffer, output: Buffer): number;

export function nativeDarwin(): boolean {
  return process.platform === "darwin" && process.argv[0] === "scriptc" && __srDarwinArm64() === 1;
}

export const darwinFlag = "--worktree-darwin-inspect";
const visibility = "same-uid-visible";

// The internal worker returns the nine little-endian words from inspect_pair.
// Keep all paths and process identities out of the response.
export function writeDarwinInspection(args: string[]): void {
  const [scope, target, admin] = args;
  const bytes = Buffer.alloc(36);
  if (
    !nativeDarwin() ||
    args.length !== 3 ||
    scope !== visibility ||
    target === undefined ||
    target === "" ||
    admin === undefined ||
    admin === "" ||
    __srDarwinInspect(Buffer.from(target + "\0"), Buffer.from(admin + "\0"), bytes) !== 1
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
interface DarwinInspection {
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
  if (!/^[0-9a-f]{72}$/u.test(reply)) return undefined;
  const bytes = Buffer.from(reply, "hex");
  const mount = mounts[bytes.readUInt32LE(0)];
  const processStatus = processes[bytes.readUInt32LE(4)];
  if (mount === undefined || processStatus === undefined) return undefined;
  const evidence: DarwinInspection = {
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
): Promise<DarwinInspection | undefined> {
  if (!nativeDarwin() || scope !== visibility || admin === undefined || admin === "")
    return undefined;
  try {
    const output = await witness.wrapHelper(procWitnessScope, () =>
      superviseProcess(runtimeProgram(), [darwinFlag, scope, target, admin], 2000, true, {
        rejectStderr: true,
      }),
    );
    return output === undefined ? undefined : decodeDarwinInspection(output.toString("utf8"));
  } catch {
    return undefined;
  }
}
