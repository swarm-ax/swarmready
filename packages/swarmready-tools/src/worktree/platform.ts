import { createLinuxAdmissionProvider } from "./admission.ts";
import type { Table } from "./mounts.ts";
import type { View } from "./observation.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";
import { noopStallWitness } from "./witness-context.ts";

export { noopStallWitness };

// Platform seams for worktree retire. Retirement reaches a provider only
// through these interfaces, so a macOS provider can plug in later without
// changing the retire sequence. Inventory never requires a provider: it keeps
// its own read-only scan and uses the no-op stall witness where the Linux one
// is unavailable.

// One admission key. Batches take keys in (rank, scope, key) order:
// rank 0 is the checkout path, 1 the admin directory, 2 a resource pool.
export interface AdmissionKey {
  readonly rank: 0 | 1 | 2;
  readonly scope: Buffer;
  readonly key: Buffer;
}
export interface AdmissionHold {
  readonly keys: readonly AdmissionKey[];
  readonly holdId?: string | undefined;
}
export interface AdmissionLockProvider {
  verifyDirectory(dir: string): Promise<boolean>;
  acquire(
    keys: readonly AdmissionKey[],
    mode: "shared" | "exclusive",
    deadline: number,
  ): Promise<AdmissionHold | undefined>;
  verifyHeld(hold: AdmissionHold): Promise<boolean>;
  verifyHeldExclusive?(
    hold: AdmissionHold,
    requiredKeys: readonly AdmissionKey[],
  ): Promise<boolean>;
  mutatorFds(hold: AdmissionHold): readonly number[];
  release(hold: AdmissionHold): Promise<void>;
  gc(dir: string): Promise<void>;
}

export type MountDiff = "unchanged" | "mount-changed";
export interface ProcessMountProvider {
  scanBatch(targets: readonly string[], deadline: number): Promise<View>;
  readMountSnapshot(): Table;
  diffMountSnapshot(before: Table, after: Table, paths: readonly string[]): MountDiff;
  checkNestedMounts(table: Table, target: string, admin?: string): string | undefined;
}

export type StallState = "clear" | "stalled" | "unknown";
export interface StallWitnessProvider {
  probeStalled(scope: string): Promise<StallState>;
  wrapHelper<T>(scope: string, run: () => Promise<T>): Promise<T>;
  handleTimeout(scope: string): Promise<void>;
  gcStaleActive(scope: string): Promise<void>;
}

// A seam without a provider names the Keep reason retire reports for it.
export type SeamReason = "platform-unsupported" | "retire-unavailable";
export type Seam<T> =
  | { readonly supported: true; readonly provider: T }
  | { readonly supported: false; readonly reason: SeamReason };

export interface PlatformSeams {
  readonly platform: NodeJS.Platform;
  readonly admission: Seam<AdmissionLockProvider>;
  readonly processMount: Seam<ProcessMountProvider>;
  readonly stallWitness: Seam<StallWitnessProvider>;
}

// Linux providers land with their retire slices: admission and the stall
// witness in S2, then the process and mount provider in S4. Until retire is
// wired in S5, worktree retire keeps returning retire-unavailable so deletion
// stays unreachable. Other platforms keep with platform-unsupported.
export function platformSeams(platform: NodeJS.Platform = process.platform): PlatformSeams {
  if (platform === "linux")
    return {
      platform,
      admission: { supported: true, provider: createLinuxAdmissionProvider() },
      processMount: { supported: true, provider: createLinuxProcessMountProvider() },
      stallWitness: { supported: true, provider: createLinuxStallWitness() },
    };
  const missing = { supported: false, reason: "platform-unsupported" } as const;
  return { platform, admission: missing, processMount: missing, stallWitness: missing };
}

// The first missing seam decides. platform-unsupported wins over
// retire-unavailable, so the next command never loops back to this platform.
export function missingSeam(seams: PlatformSeams): SeamReason | undefined {
  const reasons = [seams.admission, seams.processMount, seams.stallWitness].flatMap((seam) =>
    seam.supported ? [] : [seam.reason],
  );
  return reasons.find((reason) => reason === "platform-unsupported") ?? reasons[0];
}
