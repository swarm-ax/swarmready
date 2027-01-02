import { readFileSync } from "node:fs";

import {
  diffMounts,
  nestedMount,
  parseMounts,
  type DetailedMountDiff,
  type MountDiffMode,
  type Table,
} from "./mounts.ts";
import { processObservation, type LinuxProcessVisibility, type View } from "./observation.ts";
import type { MountDiff, ProcessMountProvider, StallWitnessProvider } from "./platform.ts";

export interface LinuxProcessMountOptions {
  readonly readMountinfo?: () => string;
  readonly processSource?: () => string[] | View;
  readonly witness?: StallWitnessProvider;
  readonly monotonic?: () => number;
  readonly containersConfig?: "default" | "none";
}

export const linuxProcessMountDefaults: { processSource?: () => string[] | View } = {};

export interface ScanBatchOptions {
  readonly deadlineMs?: number | undefined;
  readonly containerMountAllowlist?: readonly import("./user-config.ts").ContainerMountRule[];
  readonly containersConfig?: "default" | "none";
  readonly processVisibility?: LinuxProcessVisibility;
}

export type LinuxProcessMountProvider = SnapshotProvider;

export interface SnapshotProvider extends ProcessMountProvider {
  readonly launchWitness?: StallWitnessProvider;
  readonly readAnchored?: (post: boolean, deadlineMs: number) => Promise<Table>;
  readonly hasMountExceptions?: boolean;
  diffDetailed(
    before: Table,
    after: Table,
    targets: { readonly target: string | Buffer; readonly admin?: string | Buffer },
    mode?: MountDiffMode,
  ): DetailedMountDiff;
  scanBatchWithSnapshot(
    candidates: readonly {
      readonly target: string | undefined;
      readonly admin?: string | undefined;
    }[],
    allowlist?: string[],
    scanOptions?: ScanBatchOptions,
  ): Promise<{
    readonly view: View;
    readonly observedAt: number;
    readonly mountTable: Table | undefined;
  }>;
}

export function createLinuxProcessMountProvider(
  options: LinuxProcessMountOptions = {},
): LinuxProcessMountProvider {
  const readRaw = options.readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1"));
  const monotonic = options.monotonic ?? (() => performance.now());

  function readMountSnapshot(): Table {
    return parseMounts(readRaw());
  }

  function diffDetailed(
    before: Table,
    after: Table,
    targets: { readonly target: string | Buffer; readonly admin?: string | Buffer },
    mode: MountDiffMode = "pre-git",
  ): DetailedMountDiff {
    return diffMounts(before, after, targets, mode);
  }

  function diffMountSnapshot(before: Table, after: Table, paths: readonly string[]): MountDiff {
    const [target, admin] = paths;
    if (target === undefined) return "unchanged";
    const detailed = diffMounts(
      before,
      after,
      admin === undefined ? { target } : { target, admin },
      "pre-git",
    );
    return detailed.status === "unchanged" ? "unchanged" : "mount-changed";
  }

  function checkNestedMounts(table: Table, target: string, admin?: string): string | undefined {
    const rawTarget = Buffer.from(target, "utf8").toString("latin1");
    const rawAdmin =
      admin === undefined ? undefined : Buffer.from(admin, "utf8").toString("latin1");
    return nestedMount(table, rawTarget, rawAdmin);
  }

  async function scanBatchWithSnapshot(
    candidates: readonly {
      readonly target: string | undefined;
      readonly admin?: string | undefined;
    }[],
    allowlist?: string[],
    scanOptions?: ScanBatchOptions,
  ): Promise<{
    readonly view: View;
    readonly observedAt: number;
    readonly mountTable: Table | undefined;
  }> {
    let mountTable: Table | undefined;
    try {
      mountTable = readMountSnapshot();
    } catch {
      return {
        view: {
          paths: [],
          complete: false,
          partial: true,
          failure: "Unreadable or invalid /proc/self/mountinfo",
        },
        observedAt: monotonic(),
        mountTable: undefined,
      };
    }
    const effectiveContainers = scanOptions?.containersConfig ?? options.containersConfig;
    const observer = processObservation(
      options.processSource ?? linuxProcessMountDefaults.processSource,
      options.witness,
      effectiveContainers,
      scanOptions?.containerMountAllowlist,
      scanOptions?.processVisibility,
      scanOptions?.deadlineMs,
      monotonic,
    );
    const view = await observer(
      candidates.map(
        ({ target, admin }): { admin?: string | undefined; target: string | undefined } => ({
          target,
          admin,
        }),
      ),
      allowlist,
    );
    return { view, observedAt: monotonic(), mountTable };
  }

  async function scanBatch(targets: readonly string[], _deadline: number): Promise<View> {
    const { view } = await scanBatchWithSnapshot(
      targets.map(
        (target): { readonly target: string | undefined; readonly admin?: string | undefined } => ({
          target,
          admin: undefined,
        }),
      ),
    );
    return view;
  }

  return {
    scanBatch,
    readMountSnapshot,
    diffMountSnapshot,
    checkNestedMounts,
    diffDetailed,
    scanBatchWithSnapshot,
  };
}
