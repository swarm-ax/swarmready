import { createHash } from "node:crypto";
import { createServer } from "node:net";

import {
  acquireResourcePool,
  createLinuxAdmissionProvider,
  resourcePoolAdmissionKey,
} from "./admission.ts";
import type { DirectoryCheckOptions } from "./lock-dir.ts";
import type { AdmissionHold, AdmissionLockProvider } from "./platform.ts";
import {
  isValidAbsolutePath,
  normalizeAbsolutePath,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import {
  sanitizeDiagnostic,
  type ProfileConfig,
  type ProfilePortSpec,
  type SetupCommands,
} from "./setup-config.ts";

export const defaultPortProbeTimeoutMs = 500;
const defaultPoolScope = "worktree-resource-pool";
const forbiddenPortKeys = new Set(["__proto__", "constructor", "prototype"]);
const safePortNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const maxPortNameLength = 128;

export type PortAvailabilityProbe = (port: number) => boolean | Promise<boolean>;

export type PreferredSlotFn = (
  projectId: string,
  canonicalPath: string,
  slotCount: number,
) => number;

export interface SelectFreeSlotOptions {
  readonly profile: Pick<
    ProfileConfig,
    "projectId" | "slotCount" | "ports" | "sharedReservedSlots"
  >;
  readonly canonicalTarget: string;
  readonly existingRecords: readonly Pick<ResourceOwnerRecord, "slot" | "status">[];
  readonly isPortAvailable?: PortAvailabilityProbe;
  readonly preferredSlotFn?: PreferredSlotFn;
  readonly commands: Pick<SetupCommands, "allocateRetry">;
}

export type SelectFreeSlotResult =
  | {
      readonly ok: true;
      readonly slot: number;
      readonly ports: Readonly<Record<string, number>>;
    }
  | {
      readonly ok: false;
      readonly reason: "slot-exhausted";
      readonly retryCommand: string;
      readonly diagnostic: string;
    };

export type ExplicitSlotConflictKind = "out-of-range" | "reserved" | "leased" | "port-in-use";

export interface SelectExplicitSlotOptions {
  readonly profile: Pick<
    ProfileConfig,
    "projectId" | "slotCount" | "ports" | "sharedReservedSlots"
  >;
  readonly requestedSlot: number;
  readonly existingRecords: readonly Pick<ResourceOwnerRecord, "slot" | "status">[];
  readonly isPortAvailable?: PortAvailabilityProbe;
  readonly commands: Pick<SetupCommands, "inspectResource">;
}

export type SelectExplicitSlotResult =
  | {
      readonly ok: true;
      readonly slot: number;
      readonly ports: Readonly<Record<string, number>>;
    }
  | {
      readonly ok: false;
      readonly reason: "slot-unavailable";
      readonly conflictKind: ExplicitSlotConflictKind;
      readonly inspectCommand: string;
      readonly diagnostic: string;
    };

export type ResourcePoolLockProvider = AdmissionLockProvider & {
  readonly lockDir?: string | undefined;
};

export interface ResourcePoolLockOptions {
  readonly poolId: string;
  readonly scope?: string;
  readonly lockDir?: string;
  readonly provider?: ResourcePoolLockProvider;
  readonly admitBudgetMs?: number;
  readonly monotonic?: () => number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly commands: Pick<SetupCommands, "allocateRetry">;
}

export type WithResourcePoolLockResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: "admission-timeout";
      readonly retryCommand: string;
      readonly diagnostic: string;
    };

export interface LoopbackPortProbeOptions {
  readonly timeoutMs?: number;
  readonly host?: string;
}

export function preferredSlot(projectId: string, canonicalPath: string, slotCount: number): number {
  if (projectId === "" || projectId.includes("\0")) {
    throw new Error("projectId must be a non-empty string without NUL bytes.");
  }
  if (!isValidAbsolutePath(canonicalPath)) {
    throw new Error("canonicalPath must be a valid absolute path.");
  }
  if (!Number.isSafeInteger(slotCount) || slotCount < 1) {
    throw new Error("slotCount must be a positive safe integer.");
  }
  const normalized = normalizeAbsolutePath(canonicalPath);
  const digest = createHash("sha256")
    .update(projectId, "utf8")
    .update("\0", "utf8")
    .update(normalized, "utf8")
    .digest();
  return digest.readUInt32BE(0) % slotCount;
}

export function portsForSlot(
  ports: readonly ProfilePortSpec[],
  slot: number,
): Readonly<Record<string, number>> {
  const normalizedSlot = Object.is(slot, -0) ? 0 : slot;
  if (!Number.isSafeInteger(normalizedSlot) || normalizedSlot < 0) {
    throw new Error("slot must be a non-negative safe integer.");
  }
  if (ports.length === 0) {
    throw new Error("ports must be a non-empty array.");
  }
  const result: Record<string, number> = {};
  const seenNames = new Set<string>();
  const seenPorts = new Set<number>();
  for (const spec of ports) {
    if (
      spec.name.length === 0 ||
      spec.name.length > maxPortNameLength ||
      forbiddenPortKeys.has(spec.name) ||
      !safePortNamePattern.test(spec.name) ||
      seenNames.has(spec.name)
    ) {
      throw new Error("Invalid or duplicate port name: " + sanitizeDiagnostic(spec.name));
    }
    if (!Number.isSafeInteger(spec.base) || spec.base < 1 || spec.base > 65535) {
      throw new Error(
        "Port base must be an integer in 1..65535 for " + sanitizeDiagnostic(spec.name),
      );
    }
    const stride = spec.stride ?? 1;
    if (!Number.isSafeInteger(stride) || stride < 1) {
      throw new Error(
        "Port stride must be a positive integer for " + sanitizeDiagnostic(spec.name),
      );
    }
    const computed = spec.base + normalizedSlot * stride;
    if (!Number.isSafeInteger(computed) || computed < 1 || computed > 65535) {
      throw new Error(
        "Computed port " +
          String(computed) +
          " for " +
          sanitizeDiagnostic(spec.name) +
          " is outside 1..65535.",
      );
    }
    if (seenPorts.has(computed)) {
      throw new Error("Duplicate computed port " + String(computed) + ".");
    }
    seenNames.add(spec.name);
    seenPorts.add(computed);
    result[spec.name] = computed;
  }
  return Object.freeze(result);
}

function probeBindHost(
  port: number,
  host: string,
  timeoutMs: number,
): Promise<"free" | "busy" | "unsupported"> {
  return new Promise((resolve) => {
    const server = createServer();
    let settled = false;
    const finish = (outcome: "free" | "busy" | "unsupported") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        server.close(() => resolve(outcome));
      } catch {
        resolve(outcome);
      }
    };
    const timer = setTimeout(() => {
      finish("busy");
    }, timeoutMs);
    timer.unref();

    server.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      const code = error.code;
      if (host === "::1" && (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL")) {
        finish("unsupported");
        return;
      }
      finish("busy");
    });

    server.once("listening", () => {
      finish("free");
    });

    try {
      server.listen({ host, port });
    } catch {
      finish("busy");
    }
  });
}

// Bounded loopback port probe using node:net. Fails closed on errors or timeout.
export async function isLoopbackPortAvailable(
  port: number,
  options: LoopbackPortProbeOptions = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : defaultPortProbeTimeoutMs;
  if (options.host !== undefined) {
    return (await probeBindHost(port, options.host, timeoutMs)) === "free";
  }
  const v4 = await probeBindHost(port, "127.0.0.1", timeoutMs);
  if (v4 !== "free") return false;
  const v6 = await probeBindHost(port, "::1", timeoutMs);
  return v6 === "free" || v6 === "unsupported";
}

async function allPortsAvailable(
  ports: Readonly<Record<string, number>>,
  probe: PortAvailabilityProbe,
): Promise<{ readonly available: boolean; readonly busyPort?: number }> {
  for (const port of Object.values(ports)) {
    let ok: boolean;
    try {
      ok = (await probe(port)) === true;
    } catch {
      // Fail closed if the port probe throws.
      ok = false;
    }
    if (!ok) return { available: false, busyPort: port };
  }
  return { available: true };
}

export async function selectFreeSlot(
  options: SelectFreeSlotOptions,
): Promise<SelectFreeSlotResult> {
  const { profile, canonicalTarget, existingRecords, commands } = options;
  const slotCount = profile.slotCount;
  if (!Number.isSafeInteger(slotCount) || slotCount < 1) {
    return {
      ok: false,
      reason: "slot-exhausted",
      retryCommand: commands.allocateRetry,
      diagnostic: sanitizeDiagnostic(
        "No free resource slots for " +
          profile.projectId +
          " (invalid slotCount); retry with: " +
          commands.allocateRetry,
      ),
    };
  }
  const pickPreferred = options.preferredSlotFn ?? preferredSlot;
  let startSlot: number;
  try {
    startSlot = pickPreferred(profile.projectId, canonicalTarget, slotCount);
  } catch {
    return {
      ok: false,
      reason: "slot-exhausted",
      retryCommand: commands.allocateRetry,
      diagnostic: sanitizeDiagnostic(
        "Failed computing preferred slot for " +
          profile.projectId +
          "; retry with: " +
          commands.allocateRetry,
      ),
    };
  }
  if (!Number.isSafeInteger(startSlot) || startSlot < 0 || startSlot >= slotCount) {
    return {
      ok: false,
      reason: "slot-exhausted",
      retryCommand: commands.allocateRetry,
      diagnostic: sanitizeDiagnostic(
        "Preferred slot out of range for " +
          profile.projectId +
          "; retry with: " +
          commands.allocateRetry,
      ),
    };
  }

  const reserved = new Set<number>(profile.sharedReservedSlots ?? []);
  // Every record in existingRecords (including orphan and preserved-by-policy) occupies its slot.
  const leased = new Set<number>(existingRecords.map((record) => record.slot));
  const probe = options.isPortAvailable ?? isLoopbackPortAvailable;

  for (let offset = 0; offset < slotCount; offset++) {
    const slot = (startSlot + offset) % slotCount;
    if (reserved.has(slot) || leased.has(slot)) continue;
    let ports: Readonly<Record<string, number>>;
    try {
      ports = portsForSlot(profile.ports, slot);
    } catch {
      continue;
    }
    const check = await allPortsAvailable(ports, probe);
    if (check.available) {
      return { ok: true, slot, ports };
    }
  }

  return {
    ok: false,
    reason: "slot-exhausted",
    retryCommand: commands.allocateRetry,
    diagnostic: sanitizeDiagnostic(
      "All " +
        String(slotCount) +
        " resource slots for " +
        profile.projectId +
        " are reserved, leased, or have busy ports; retry with: " +
        commands.allocateRetry,
    ),
  };
}

// Single-attempt explicit slot allocation with NO fallback (WL-resource-explicit-slot).
export async function selectExplicitSlot(
  options: SelectExplicitSlotOptions,
): Promise<SelectExplicitSlotResult> {
  const { profile, existingRecords, commands } = options;
  const requestedSlot = Object.is(options.requestedSlot, -0) ? 0 : options.requestedSlot;
  const fail = (
    conflictKind: ExplicitSlotConflictKind,
    reasonText: string,
  ): SelectExplicitSlotResult => ({
    ok: false,
    reason: "slot-unavailable",
    conflictKind,
    inspectCommand: commands.inspectResource,
    diagnostic: sanitizeDiagnostic(
      "Explicit slot " +
        String(requestedSlot) +
        " for " +
        profile.projectId +
        " is unavailable (" +
        reasonText +
        "); inspect with: " +
        commands.inspectResource,
    ),
  });

  if (
    !Number.isSafeInteger(requestedSlot) ||
    requestedSlot < 0 ||
    requestedSlot >= profile.slotCount
  ) {
    return fail("out-of-range", "outside 0.." + String(profile.slotCount - 1));
  }
  if ((profile.sharedReservedSlots ?? []).includes(requestedSlot)) {
    return fail("reserved", "shared reserved slot");
  }
  if (existingRecords.some((record) => record.slot === requestedSlot)) {
    return fail("leased", "already leased by another checkout");
  }

  let ports: Readonly<Record<string, number>>;
  try {
    ports = portsForSlot(profile.ports, requestedSlot);
  } catch {
    return fail("out-of-range", "computed port out of valid 1..65535 range");
  }

  const probe = options.isPortAvailable ?? isLoopbackPortAvailable;
  const check = await allPortsAvailable(ports, probe);
  if (!check.available) {
    return fail(
      "port-in-use",
      "port " + String(check.busyPort ?? "unknown") + " is busy or unavailable",
    );
  }
  return { ok: true, slot: requestedSlot, ports };
}

export async function withResourcePoolLock<T>(
  options: ResourcePoolLockOptions,
  fn: (hold: AdmissionHold) => T | Promise<T>,
): Promise<WithResourcePoolLockResult<T>> {
  const provider: ResourcePoolLockProvider =
    options.provider ??
    createLinuxAdmissionProvider({
      ...(options.lockDir !== undefined ? { lockDir: options.lockDir } : {}),
      ...(options.monotonic !== undefined ? { monotonic: options.monotonic } : {}),
      ...(options.dirCheck !== undefined ? { dirCheck: options.dirCheck } : {}),
    });
  const key = resourcePoolAdmissionKey(options.scope ?? defaultPoolScope, options.poolId);
  const acquired = await acquireResourcePool(provider, key, {
    ...(options.admitBudgetMs !== undefined ? { admitBudgetMs: options.admitBudgetMs } : {}),
    ...(options.monotonic !== undefined ? { monotonic: options.monotonic } : {}),
  });
  if (!acquired.ok) {
    return {
      ok: false,
      reason: "admission-timeout",
      retryCommand: options.commands.allocateRetry,
      diagnostic: sanitizeDiagnostic(
        "Resource pool lock timed out for " +
          options.poolId +
          "; retry with: " +
          options.commands.allocateRetry +
          " (inspect holder: " +
          acquired.diagnostic +
          ")",
      ),
    };
  }
  try {
    const value = await fn(acquired.hold);
    return { ok: true, value };
  } finally {
    await provider.release(acquired.hold);
  }
}
