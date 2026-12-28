import {
  createLinuxAdmissionProvider,
  probeAdmissionHeld,
  type AdmissionProbeResult,
  type RetireAdmissionProvider,
} from "./admission.ts";
import { createDarwinProvider, inspectDarwin, nativeDarwin } from "./darwin.ts";
import type { DirectoryCheckOptions } from "./lock-dir.ts";
import type { Table } from "./mounts.ts";
import type { View } from "./observation.ts";
import { createLinuxProcessMountProvider, type SnapshotProvider } from "./process-mount.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";
import { noopStallWitness } from "./witness-context.ts";

export { noopStallWitness };

// These factories cover retirement and its orphan journal scans. Inventory,
// recovery, setup and resource commands retain their own provider defaults.
// Standalone eligibility and revalidation callers can still omit providers.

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
type Missing = { readonly supported: false; readonly reason: SeamReason };

interface LockOptions {
  readonly lockDir?: string;
  readonly dirCheck?: DirectoryCheckOptions;
}

export type CreateAdmission = (
  options: LockOptions & {
    readonly monotonic: () => number;
    readonly now: () => number;
  },
) => RetireAdmissionProvider;

export interface PlatformSeams {
  readonly inspectDarwin?: typeof inspectDarwin;
  readonly platform: NodeJS.Platform;
  readonly admission:
    | Missing
    | {
        readonly supported: true;
        readonly create: CreateAdmission;
        probe(
          keys: readonly AdmissionKey[],
          options: LockOptions & { readonly env: NodeJS.ProcessEnv },
        ): Promise<AdmissionProbeResult>;
      };
  readonly processMount:
    | Missing
    | {
        readonly supported: true;
        create(options: {
          readonly reportDarwin?: (sample: import("./darwin.ts").DarwinInspection) => void;
          readonly processSource?: () => string[] | View;
          readonly witness: StallWitnessProvider;
          readonly monotonic: () => number;
          readonly containersConfig: "default" | "none";
        }): SnapshotProvider;
      };
  readonly stallWitness:
    | Missing
    | {
        readonly supported: true;
        create(options: {
          readonly witnessDir: string;
          readonly dirCheck?: DirectoryCheckOptions;
        }): StallWitnessProvider;
      };
}

// Construct providers only when retirement has resolved the directories,
// clocks and inspection preferences for this run.
export function platformSeams(platform: NodeJS.Platform = process.platform): PlatformSeams {
  if (platform === "linux")
    return {
      platform,
      admission: {
        supported: true,
        create: createLinuxAdmissionProvider,
        probe: probeAdmissionHeld,
      },
      processMount: { supported: true, create: createLinuxProcessMountProvider },
      stallWitness: { supported: true, create: createLinuxStallWitness },
    };
  const missing = { supported: false, reason: "platform-unsupported" } as const;
  if (platform === "darwin" && nativeDarwin())
    return {
      platform,
      admission: {
        supported: true,
        create: (options) =>
          createLinuxAdmissionProvider({
            ...options,
            dirCheck: { ...options.dirCheck, darwinAdmission: true },
            flock: "native",
          }),
        probe: (keys, options) =>
          probeAdmissionHeld(keys, {
            ...options,
            dirCheck: { ...options.dirCheck, darwinAdmission: true },
            flock: "native",
          }),
      },
      stallWitness: {
        supported: true,
        create: (options) =>
          createLinuxStallWitness({
            ...options,
            dirCheck: { ...options.dirCheck, darwinAdmission: true },
            flock: "native",
          }),
      },
      inspectDarwin,
      processMount: { supported: true, create: createDarwinProvider },
    };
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
