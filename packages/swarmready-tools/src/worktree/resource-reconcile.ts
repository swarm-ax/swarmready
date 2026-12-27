/**
 * Pure, strictly report-only worktree resource reconciliation (`mutated: false`).
 *
 * Joins Git worktree registrations, durable resource owner records, container
 * ownership metadata, evidence references, and corrupt registry entries into a
 * deterministic classification report without mutating the filesystem, Git
 * metadata, or containers.
 *
 * Boundary model:
 * - Pass 1 validates every input item (`registrations`, `records`, `containers`,
 *   `evidenceRefs`, `invalidRecords`) uniformly using own data properties only,
 *   with zero type coercion and strict `typeof` checks on every field.
 * - Pass 4d propagates every valid `checkoutId` and `canonicalTarget` carried by
 *   rejected entries so matching checkout groups fail closed as
 *   `ownership-unknown` (never `healthy` or `prunable-eligible-review`).
 *
 * Input precondition:
 * - Callers pass ordinary arrays and plain JSON-compatible data objects
 *   deserialized from Git, registry files, CLI arguments, or container/evidence
 *   inventories. Hardening against hostile in-memory `Proxy` traps,
 *   symbol-keyed accessors, or array-index getters is deferred as a non-blocking
 *   follow-up.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";

import {
  computeCheckoutId,
  isValidAbsolutePath,
  isValidCheckoutId,
  isValidProjectId,
  normalizeAbsolutePath,
  validateResourceOwnerRecord,
  type InvalidRegistryEntry,
  type ResourceOwnerRecord,
  type ResourceRecordStatus,
} from "./resource-registry.ts";
import { sanitizeDiagnostic, type SetupCommands } from "./setup-config.ts";

export const defaultReconciliationGraceSeconds = 86_400;

const controlChars = /[\p{Cc}]/u;

export interface GitRegistrationEntry {
  readonly path: string;
  readonly adminDir?: string;
  readonly repoCommon?: string;
  readonly prunable: boolean;
  readonly prunableReason?: string;
  readonly missingAtMs?: number;
}

export interface ContainerEntry {
  readonly id: string;
  readonly name?: string;
  readonly projectId?: string;
  readonly canonicalTarget?: string;
  readonly checkoutId?: string;
  readonly running: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface EvidenceRefEntry {
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
  readonly path: string;
  readonly digestVerified?: boolean;
}

export type ReconcileClassification =
  | "healthy"
  | "prunable-within-grace"
  | "prunable-eligible-review"
  | "orphan-live-resources"
  | "ownership-unknown";

export type ReconcileReason =
  | "prunable-registration"
  | "resource-orphan"
  | "resource-ownership-unknown";

export interface ReconciledResourceEntry {
  readonly key: string;
  readonly classification: ReconcileClassification;
  readonly reason?: ReconcileReason;
  readonly projectId: string;
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
  readonly repoCommon?: string;
  readonly adminDir?: string;
  readonly checkoutDirExists: boolean;
  readonly registrationPresent: boolean;
  readonly prunable: boolean;
  readonly prunableReason?: string;
  readonly duplicateRegistrations: boolean;
  readonly missingAtMs?: number;
  readonly missingAgeMs?: number;
  readonly graceRemainingMs?: number;
  readonly recordCount: number;
  readonly recordCheckoutIds: readonly string[];
  readonly recordStatuses: readonly ResourceRecordStatus[];
  readonly containerCount: number;
  readonly runningContainerCount: number;
  readonly stoppedContainerCount: number;
  readonly containerIds: readonly string[];
  readonly runningContainerIds: readonly string[];
  readonly stoppedContainerIds: readonly string[];
  readonly evidenceCount: number;
  readonly evidencePaths: readonly string[];
  readonly inspectCommand: string;
  readonly diagnostic: string;
}

export interface ReconcileCounts {
  readonly total: number;
  readonly healthy: number;
  readonly prunableWithinGrace: number;
  readonly prunableEligibleReview: number;
  readonly orphanLiveResources: number;
  readonly ownershipUnknown: number;
  readonly invalidRecords: number;
}

export interface ReconcileProjectResourcesOptions {
  readonly projectId: string;
  readonly registrations: readonly GitRegistrationEntry[];
  readonly records: readonly ResourceOwnerRecord[];
  readonly invalidRecords?: readonly InvalidRegistryEntry[];
  readonly containers: readonly ContainerEntry[];
  readonly evidenceRefs: readonly EvidenceRefEntry[];
  readonly nowMs: number;
  readonly graceSeconds?: number;
  readonly pathExists?: (path: string) => boolean;
  readonly commands: Pick<SetupCommands, "inspectResource">;
}

export type ReconcileProjectResourcesResult =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly nowMs: number;
      readonly graceSeconds: number;
      readonly mutated: false;
      readonly entries: readonly ReconciledResourceEntry[];
      readonly invalidRecords: readonly InvalidRegistryEntry[];
      readonly counts: ReconcileCounts;
    }
  | {
      readonly ok: false;
      readonly reason: "reconcile-config-invalid";
      readonly mutated: false;
      readonly inspectCommand: string;
      readonly diagnostic: string;
    };

interface GroupRegistration {
  readonly path: string;
  readonly adminDir?: string;
  readonly repoCommon?: string;
  readonly prunable?: boolean;
  readonly prunableReason?: string;
  readonly missingAtMs?: number;
}

interface GroupContainer {
  readonly id: string;
  readonly name?: string;
  readonly projectId?: string;
  readonly canonicalTarget?: string;
  readonly checkoutId?: string;
  readonly running?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

interface GroupEvidenceRef {
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
  readonly path: string;
  readonly digestVerified?: boolean;
}

interface JoinedGroup {
  key: string;
  checkoutId?: string;
  canonicalTarget?: string;
  repoCommon?: string;
  adminDir?: string;
  registrations: GroupRegistration[];
  records: ResourceOwnerRecord[];
  containers: GroupContainer[];
  evidenceRefs: GroupEvidenceRef[];
  ambiguous: boolean;
  ambiguityDetails: string[];
  foreignCollisionDetails: string[];
  duplicateRegistrations: boolean;
}

interface NormalizedRegistration {
  readonly raw: GitRegistrationEntry;
  readonly canonicalTarget: string;
  readonly repoCommon?: string;
  readonly adminDir?: string;
  readonly checkoutId?: string;
}

interface NormalizedContainer {
  readonly container: ContainerEntry;
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
}

interface NormalizedForeignContainer {
  readonly container: GroupContainer;
  readonly projectId: string;
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
  readonly hasInvalidCheckoutId: boolean;
  readonly hasInvalidCanonicalTarget: boolean;
  readonly rawFingerprint?: string;
}

interface NormalizedEvidenceRef {
  readonly ev: EvidenceRefEntry;
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
}

interface RejectedOwnershipRef {
  readonly checkoutId?: string;
  readonly canonicalTarget?: string;
  readonly detail: string;
}

type ValidateRegistrationResult =
  | { readonly ok: true; readonly value: NormalizedRegistration }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly repoCommon?: string;
      readonly registration?: GroupRegistration;
      readonly rawFingerprint: string;
    };

type ValidateContainerResult =
  | { readonly ok: "valid"; readonly value: NormalizedContainer }
  | { readonly ok: "foreign"; readonly value: NormalizedForeignContainer }
  | {
      readonly ok: "rejected";
      readonly detail: string;
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly container?: GroupContainer;
      readonly rawFingerprint?: string;
    };

type ValidateEvidenceRefResult =
  | { readonly ok: true; readonly value: NormalizedEvidenceRef }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly evidenceRef?: GroupEvidenceRef;
      readonly rawFingerprint?: string;
    };

type ValidateOwnerRecordResult =
  | { readonly ok: true; readonly record: ResourceOwnerRecord }
  | {
      readonly ok: false;
      readonly invalidEntry: InvalidRegistryEntry;
      readonly detail: string;
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly repoCommon?: string;
      readonly adminDir?: string;
      readonly record?: ResourceOwnerRecord;
      readonly extraCheckoutId?: string;
      readonly rawFingerprint?: string;
    };

const maxSafeInspectDepth = 16;

function encodeCodeUnits(value: string): string {
  let out = "";
  let chunkStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      if (i > chunkStart) out += value.slice(chunkStart, i);
      out += code === 0x5c ? "\\\\" : "\\u" + code.toString(16).padStart(4, "0");
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return value;
  return chunkStart < value.length ? out + value.slice(chunkStart) : out;
}

function stableDigest(payload: string): string {
  return createHash("sha256").update(encodeCodeUnits(payload)).digest("hex").slice(0, 16);
}

function encodeString(value: string): string {
  const encoded = encodeCodeUnits(value);
  return "s:" + String(encoded.length) + ":" + encoded;
}

function encodePrimitiveOrTag(value: unknown): string | undefined {
  if (value === undefined) return "u";
  if (value === null) return "n";
  if (typeof value === "boolean") return value ? "b:1" : "b:0";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "d:NaN";
    if (value === 0 && 1 / value === -Infinity) return "d:-0";
    return "d:" + String(value);
  }
  if (typeof value === "bigint") return "i:" + String(value);
  if (typeof value === "string") return encodeString(value);
  if (typeof value === "symbol") return "y";
  if (typeof value === "function") return "f";
  return undefined;
}

function encodeSafePrimitive(value: unknown): string {
  return encodePrimitiveOrTag(value) ?? "x";
}

function safeCanonicalSerialize(
  value: unknown,
  seen: Set<object> = new Set<object>(),
  depth = 0,
): string {
  const primitive = encodePrimitiveOrTag(value);
  if (primitive !== undefined) return primitive;
  if (typeof value !== "object" || value === null) return "x";
  if (depth >= maxSafeInspectDepth) return "max-depth";
  if (seen.has(value)) return "cycle";

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let keys: string[];
      try {
        keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
      } catch {
        return "a:" + String(value.length) + ":keys-err";
      }
      const parts: string[] = [];
      for (const key of keys) {
        if (key === "length") continue;
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(value, key);
        } catch {
          parts.push(encodeString(key) + "=desc-err");
          continue;
        }
        if (desc === undefined) continue;
        if (!("value" in desc)) {
          parts.push(encodeString(key) + "=accessor");
        } else {
          parts.push(encodeString(key) + "=" + safeCanonicalSerialize(desc.value, seen, depth + 1));
        }
      }
      return "a:" + String(value.length) + ":[" + parts.join(",") + "]";
    }

    let protoTag = "other";
    try {
      const proto: unknown = Object.getPrototypeOf(value);
      protoTag = proto === Object.prototype ? "obj" : proto === null ? "null" : "nonplain";
    } catch {
      protoTag = "proto-err";
    }

    let keys: string[];
    try {
      keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
    } catch {
      return "o:" + protoTag + ":keys-err";
    }

    const parts: string[] = [];
    for (const key of keys) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        parts.push(encodeString(key) + "=desc-err");
        continue;
      }
      if (desc === undefined) continue;
      if (!("value" in desc)) {
        parts.push(encodeString(key) + "=accessor");
      } else {
        parts.push(encodeString(key) + "=" + safeCanonicalSerialize(desc.value, seen, depth + 1));
      }
    }

    let symbolCount = 0;
    try {
      symbolCount = Object.getOwnPropertySymbols(value).length;
    } catch {
      symbolCount = -1;
    }

    return "o:" + protoTag + ":y" + String(symbolCount) + ":{" + parts.join(",") + "}";
  } finally {
    seen.delete(value);
  }
}

function findAccessorProperty(
  value: unknown,
  path: string,
  seen: Set<object> = new Set<object>(),
  depth = 0,
): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (depth >= maxSafeInspectDepth || seen.has(value)) return undefined;
  seen.add(value);
  try {
    let keys: string[];
    try {
      keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
    } catch {
      return path;
    }
    for (const key of keys) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return path + "." + key;
      }
      if (desc === undefined) continue;
      if (!("value" in desc)) {
        return path + "." + key;
      }
      const nested = findAccessorProperty(desc.value, path + "." + key, seen, depth + 1);
      if (nested !== undefined) return nested;
    }
    let syms: symbol[];
    try {
      syms = Object.getOwnPropertySymbols(value);
    } catch {
      return path;
    }
    for (const sym of syms) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, sym);
      } catch {
        return path + ".[symbol]";
      }
      if (desc !== undefined && !("value" in desc)) {
        return path + ".[symbol]";
      }
    }
    return undefined;
  } finally {
    seen.delete(value);
  }
}

type SafeCloneResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly detail: string };

function cloneSafePlainValue(
  value: unknown,
  path: string,
  seen: Set<object>,
  depth: number,
): SafeCloneResult {
  if (typeof value !== "object" || value === null) {
    return { ok: true, value };
  }
  if (depth >= maxSafeInspectDepth) {
    return { ok: false, detail: path + " exceeds maximum nesting depth" };
  }
  if (seen.has(value)) {
    return { ok: false, detail: path + " contains circular reference" };
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let keys: string[];
      try {
        keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
      } catch {
        return { ok: false, detail: path + " cannot be inspected" };
      }
      for (const key of keys) {
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(value, key);
        } catch {
          return {
            ok: false,
            detail: path + "." + sanitizeDiagnostic(key) + " cannot be inspected",
          };
        }
        if (desc !== undefined && !("value" in desc)) {
          return {
            ok: false,
            detail: path + "." + sanitizeDiagnostic(key) + " must not be an accessor property",
          };
        }
      }
      if (value.length > 256) {
        return { ok: false, detail: path + " must be a JSON object" };
      }
      const copy: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (desc === undefined) {
          copy.push(undefined);
          continue;
        }
        const child = cloneSafePlainValue(
          desc.value,
          path + "[" + String(i) + "]",
          seen,
          depth + 1,
        );
        if (!child.ok) return child;
        copy.push(child.value);
      }
      return { ok: true, value: copy };
    }

    let proto: unknown;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      return { ok: false, detail: path + " must be a plain object" };
    }
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, detail: path + " must be a plain object" };
    }

    let syms: symbol[];
    try {
      syms = Object.getOwnPropertySymbols(value);
    } catch {
      return { ok: false, detail: path + " cannot be inspected" };
    }
    for (const sym of syms) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, sym);
      } catch {
        return { ok: false, detail: path + " cannot be inspected" };
      }
      if (desc !== undefined && !("value" in desc)) {
        return { ok: false, detail: path + " must not contain accessor properties" };
      }
    }

    let keys: string[];
    try {
      keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
    } catch {
      return { ok: false, detail: path + " cannot be inspected" };
    }

    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return {
          ok: false,
          detail: path + "." + sanitizeDiagnostic(key) + " cannot be inspected",
        };
      }
      if (desc === undefined) continue;
      if (!("value" in desc)) {
        return {
          ok: false,
          detail: path + "." + sanitizeDiagnostic(key) + " must not be an accessor property",
        };
      }
      const child = cloneSafePlainValue(desc.value, path + "." + key, seen, depth + 1);
      if (!child.ok) return child;
      Object.defineProperty(copy, key, {
        value: child.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ok: true, value: copy };
  } finally {
    seen.delete(value);
  }
}

function snapshotRecordForValidation(
  rawRec: unknown,
):
  | { readonly ok: true; readonly copy: Record<string, unknown> }
  | { readonly ok: false; readonly detail: string } {
  if (typeof rawRec !== "object" || rawRec === null || Array.isArray(rawRec)) {
    return { ok: false, detail: "record must be a JSON object" };
  }
  const cloned = cloneSafePlainValue(rawRec, "record", new Set<object>(), 0);
  if (!cloned.ok) return cloned;
  return { ok: true, copy: cloned.value as Record<string, unknown> };
}

function buildUnknownContentHash(
  detail: string,
  init?: {
    readonly checkoutId?: string;
    readonly canonicalTarget?: string;
    readonly repoCommon?: string;
    readonly adminDir?: string;
    readonly registration?: GroupRegistration;
    readonly record?: ResourceOwnerRecord;
    readonly container?: GroupContainer;
    readonly evidenceRef?: GroupEvidenceRef;
    readonly rawFingerprint?: string;
  },
): string {
  const reg = init?.registration;
  const rec = init?.record;
  const ctr = init?.container;
  const ev = init?.evidenceRef;
  const payload = [
    encodeString("detail") + "=" + encodeString(detail),
    encodeString("checkoutId") + "=" + encodeSafePrimitive(init?.checkoutId ?? null),
    encodeString("canonicalTarget") + "=" + encodeSafePrimitive(init?.canonicalTarget ?? null),
    encodeString("repoCommon") + "=" + encodeSafePrimitive(init?.repoCommon ?? null),
    encodeString("adminDir") + "=" + encodeSafePrimitive(init?.adminDir ?? null),
    encodeString("rawFingerprint") + "=" + encodeSafePrimitive(init?.rawFingerprint ?? null),
    encodeString("registration") +
      "=" +
      (reg === undefined
        ? "n"
        : [
            encodeSafePrimitive(reg.path),
            encodeSafePrimitive(reg.adminDir ?? null),
            encodeSafePrimitive(reg.repoCommon ?? null),
            encodeSafePrimitive(reg.prunable ?? null),
            encodeSafePrimitive(reg.prunableReason ?? null),
            encodeSafePrimitive(reg.missingAtMs ?? null),
          ].join(",")),
    encodeString("record") +
      "=" +
      (rec === undefined
        ? "n"
        : [
            encodeSafePrimitive(rec.projectId),
            encodeSafePrimitive(rec.checkoutId),
            encodeSafePrimitive(rec.repoCommon),
            encodeSafePrimitive(rec.canonicalTarget),
            encodeSafePrimitive(rec.adminDir),
            encodeSafePrimitive(rec.slot),
            encodeSafePrimitive(rec.status),
          ].join(",")),
    encodeString("container") +
      "=" +
      (ctr === undefined
        ? "n"
        : [
            encodeSafePrimitive(ctr.id),
            encodeSafePrimitive(ctr.name ?? null),
            encodeSafePrimitive(ctr.projectId ?? null),
            encodeSafePrimitive(ctr.canonicalTarget ?? null),
            encodeSafePrimitive(ctr.checkoutId ?? null),
            encodeSafePrimitive(ctr.running ?? null),
            ctr.labels === undefined ? "n" : safeCanonicalSerialize(ctr.labels),
          ].join(",")),
    encodeString("evidenceRef") +
      "=" +
      (ev === undefined
        ? "n"
        : [
            encodeSafePrimitive(ev.checkoutId ?? null),
            encodeSafePrimitive(ev.canonicalTarget ?? null),
            encodeSafePrimitive(ev.path),
            encodeSafePrimitive(ev.digestVerified ?? null),
          ].join(",")),
  ].join(";");
  return stableDigest(payload);
}

function defaultPathExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function cmpAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort(cmpAscii));
}

function isNonEmptySafe(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !controlChars.test(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function validateStringRecord(
  value: unknown,
):
  | { readonly ok: true; readonly value: Readonly<Record<string, string>> }
  | { readonly ok: false } {
  if (!isPlainRecordObject(value)) return { ok: false };
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value).sort(cmpAscii);
  } catch {
    return { ok: false };
  }
  const copy = Object.create(null) as Record<string, string>;
  for (const key of keys) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return { ok: false };
    }
    if (desc === undefined || !("value" in desc) || typeof desc.value !== "string") {
      return { ok: false };
    }
    Object.defineProperty(copy, key, {
      value: desc.value,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return { ok: true, value: Object.freeze(copy) };
}

function extractCheckoutIdFromRecordFilename(filename: unknown): string | undefined {
  if (typeof filename !== "string" || !filename.endsWith(".json")) return undefined;
  const candidate = filename.slice(0, -5);
  return isValidCheckoutId(candidate) ? candidate : undefined;
}

function safeOwnDataProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  try {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || !("value" in desc)) return undefined;
    return desc.value;
  } catch {
    return undefined;
  }
}

// Strict Pass 1 validator for GitRegistrationEntry (own data properties only, zero coercion).
function validateGitRegistrationEntry(rawReg: unknown): ValidateRegistrationResult {
  if (!isPlainRecordObject(rawReg)) {
    const rawPath = safeOwnDataProperty(rawReg, "path");
    const rawRepoCommon = safeOwnDataProperty(rawReg, "repoCommon");
    const validTarget = isValidAbsolutePath(rawPath) ? normalizeAbsolutePath(rawPath) : undefined;
    const validRepoCommon = isValidAbsolutePath(rawRepoCommon)
      ? normalizeAbsolutePath(rawRepoCommon)
      : undefined;
    const partialCheckoutId =
      validTarget !== undefined && validRepoCommon !== undefined
        ? computeCheckoutId(validTarget, validRepoCommon)
        : undefined;
    return {
      ok: false,
      detail: "Git registration must be a plain object",
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
      ...(validTarget === undefined ? {} : { canonicalTarget: validTarget }),
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }

  const rawPath = safeOwnDataProperty(rawReg, "path");
  const rawRepoCommon = safeOwnDataProperty(rawReg, "repoCommon");
  const rawAdminDir = safeOwnDataProperty(rawReg, "adminDir");
  const rawPrunable = safeOwnDataProperty(rawReg, "prunable");
  const rawPrunableReason = safeOwnDataProperty(rawReg, "prunableReason");
  const rawMissingAtMs = safeOwnDataProperty(rawReg, "missingAtMs");

  const validTarget = isValidAbsolutePath(rawPath) ? normalizeAbsolutePath(rawPath) : undefined;
  const validRepoCommon = isValidAbsolutePath(rawRepoCommon)
    ? normalizeAbsolutePath(rawRepoCommon)
    : undefined;
  const validAdminDir = isValidAbsolutePath(rawAdminDir)
    ? normalizeAbsolutePath(rawAdminDir)
    : undefined;
  const partialCheckoutId =
    validTarget !== undefined && validRepoCommon !== undefined
      ? computeCheckoutId(validTarget, validRepoCommon)
      : undefined;
  // Invalid missingAtMs is treated conservatively as undefined (stays within grace).
  const safeMissingAtMs = isSafeNonNegativeInteger(rawMissingAtMs)
    ? rawMissingAtMs === 0
      ? 0
      : rawMissingAtMs
    : undefined;

  const snapshot: GroupRegistration = Object.freeze({
    path: validTarget ?? (typeof rawPath === "string" ? rawPath : ""),
    ...(validAdminDir === undefined ? {} : { adminDir: validAdminDir }),
    ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
    ...(typeof rawPrunable === "boolean" ? { prunable: rawPrunable } : {}),
    ...(typeof rawPrunableReason === "string" ? { prunableReason: rawPrunableReason } : {}),
    ...(safeMissingAtMs === undefined ? {} : { missingAtMs: safeMissingAtMs }),
  });

  const regAccessor = findAccessorProperty(rawReg, "registration");
  if (regAccessor !== undefined) {
    return {
      ok: false,
      detail: "Git registration contains accessor property " + sanitizeDiagnostic(regAccessor),
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
      ...(validTarget === undefined ? {} : { canonicalTarget: validTarget }),
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }
  if (validTarget === undefined) {
    return {
      ok: false,
      detail: "Git registration has invalid path",
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }
  if (typeof rawPrunable !== "boolean") {
    return {
      ok: false,
      detail: "Git registration has invalid prunable flag (must be boolean)",
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
      canonicalTarget: validTarget,
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }
  if (rawRepoCommon !== undefined && validRepoCommon === undefined) {
    return {
      ok: false,
      detail: "Git registration has invalid repoCommon path",
      canonicalTarget: validTarget,
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }
  if (rawAdminDir !== undefined && validAdminDir === undefined) {
    return {
      ok: false,
      detail: "Git registration has invalid adminDir path",
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
      canonicalTarget: validTarget,
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }
  if (rawPrunableReason !== undefined && typeof rawPrunableReason !== "string") {
    return {
      ok: false,
      detail: "Git registration has invalid prunableReason (must be string)",
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
      canonicalTarget: validTarget,
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      registration: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawReg),
    };
  }

  const cleanReg: GitRegistrationEntry = Object.freeze({
    path: validTarget,
    ...(validAdminDir === undefined ? {} : { adminDir: validAdminDir }),
    ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
    prunable: rawPrunable,
    ...(typeof rawPrunableReason === "string" ? { prunableReason: rawPrunableReason } : {}),
    ...(safeMissingAtMs === undefined ? {} : { missingAtMs: safeMissingAtMs }),
  });

  return {
    ok: true,
    value: {
      raw: cleanReg,
      canonicalTarget: validTarget,
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      ...(validAdminDir === undefined ? {} : { adminDir: validAdminDir }),
      ...(partialCheckoutId === undefined ? {} : { checkoutId: partialCheckoutId }),
    },
  };
}

// Strict Pass 1 validator for ResourceOwnerRecord (snapshot + schema + digest + projectId).
function validateResourceOwnerRecordEntry(
  rawRec: unknown,
  projectId: string,
): ValidateOwnerRecordResult {
  const snapshot = snapshotRecordForValidation(rawRec);
  const validated = snapshot.ok
    ? validateResourceOwnerRecord(snapshot.copy)
    : ({ ok: false, detail: snapshot.detail } as const);
  if (!validated.ok) {
    const cleanDetail = sanitizeDiagnostic(validated.detail);
    const rawCheckoutId = safeOwnDataProperty(rawRec, "checkoutId");
    const rawCanonicalTarget = safeOwnDataProperty(rawRec, "canonicalTarget");
    const rawRepoCommon = safeOwnDataProperty(rawRec, "repoCommon");
    const validCheckoutId = isValidCheckoutId(rawCheckoutId) ? rawCheckoutId : undefined;
    const validCanonicalTarget = isValidAbsolutePath(rawCanonicalTarget)
      ? normalizeAbsolutePath(rawCanonicalTarget)
      : undefined;
    const validRepoCommon = isValidAbsolutePath(rawRepoCommon)
      ? normalizeAbsolutePath(rawRepoCommon)
      : undefined;
    const derivedCheckoutId =
      validCanonicalTarget !== undefined && validRepoCommon !== undefined
        ? computeCheckoutId(validCanonicalTarget, validRepoCommon)
        : undefined;
    const rawFingerprint = safeCanonicalSerialize(rawRec);
    const invalidEntry: InvalidRegistryEntry = Object.freeze({
      filename: "invalid-record-" + stableDigest(rawFingerprint + "\0" + cleanDetail),
      detail: cleanDetail,
    });
    return {
      ok: false,
      invalidEntry,
      detail: "Invalid resource owner record: " + invalidEntry.detail,
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      ...(validRepoCommon === undefined ? {} : { repoCommon: validRepoCommon }),
      ...(derivedCheckoutId !== undefined && derivedCheckoutId !== validCheckoutId
        ? { extraCheckoutId: derivedCheckoutId }
        : {}),
      rawFingerprint,
    };
  }
  const rec = validated.record;
  const expectedCheckoutId = computeCheckoutId(rec.canonicalTarget, rec.repoCommon);
  if (rec.checkoutId !== expectedCheckoutId) {
    const invalidEntry: InvalidRegistryEntry = Object.freeze({
      filename: rec.checkoutId + ".json",
      detail: sanitizeDiagnostic(
        "Record checkoutId " + rec.checkoutId + " does not match canonicalTarget/repoCommon digest",
      ),
    });
    return {
      ok: false,
      invalidEntry,
      detail: "Resource owner record checkoutId does not match canonicalTarget/repoCommon digest",
      checkoutId: rec.checkoutId,
      canonicalTarget: rec.canonicalTarget,
      repoCommon: rec.repoCommon,
      adminDir: rec.adminDir,
      record: rec,
      extraCheckoutId: expectedCheckoutId,
    };
  }
  if (rec.projectId !== projectId) {
    const invalidEntry: InvalidRegistryEntry = Object.freeze({
      filename: rec.checkoutId + ".json",
      detail: sanitizeDiagnostic(
        "Record projectId " + rec.projectId + " does not match " + projectId,
      ),
    });
    return {
      ok: false,
      invalidEntry,
      detail: "Resource owner record belongs to a different project",
      checkoutId: rec.checkoutId,
      canonicalTarget: rec.canonicalTarget,
      repoCommon: rec.repoCommon,
      adminDir: rec.adminDir,
      record: rec,
    };
  }
  return { ok: true, record: rec };
}

// Strict Pass 1 validator for ContainerEntry (own data properties only, strict typeof, zero coercion).
function validateContainerEntry(rawContainer: unknown, projectId: string): ValidateContainerResult {
  if (!isPlainRecordObject(rawContainer)) {
    const rawCheckoutId = safeOwnDataProperty(rawContainer, "checkoutId");
    const rawTarget = safeOwnDataProperty(rawContainer, "canonicalTarget");
    const validCheckoutId = isValidCheckoutId(rawCheckoutId) ? rawCheckoutId : undefined;
    const validCanonicalTarget = isValidAbsolutePath(rawTarget)
      ? normalizeAbsolutePath(rawTarget)
      : undefined;
    return {
      ok: "rejected",
      detail: "Container entry must be a plain object",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }

  const rawId = safeOwnDataProperty(rawContainer, "id");
  const rawName = safeOwnDataProperty(rawContainer, "name");
  const rawProjectId = safeOwnDataProperty(rawContainer, "projectId");
  const rawCheckoutId = safeOwnDataProperty(rawContainer, "checkoutId");
  const rawTarget = safeOwnDataProperty(rawContainer, "canonicalTarget");
  const rawRunning = safeOwnDataProperty(rawContainer, "running");
  const rawLabels = safeOwnDataProperty(rawContainer, "labels");

  const validCheckoutId =
    rawCheckoutId !== undefined && isValidCheckoutId(rawCheckoutId) ? rawCheckoutId : undefined;
  const validCanonicalTarget =
    rawTarget !== undefined && isValidAbsolutePath(rawTarget)
      ? normalizeAbsolutePath(rawTarget)
      : undefined;
  const validId = isNonEmptySafe(rawId) ? rawId : undefined;
  const validRunning = typeof rawRunning === "boolean" ? rawRunning : undefined;
  const validName = typeof rawName === "string" ? rawName : undefined;
  const validProjectId = isValidProjectId(rawProjectId) ? rawProjectId : undefined;

  const snapshot: GroupContainer = Object.freeze({
    id: validId ?? "",
    ...(validName === undefined ? {} : { name: validName }),
    ...(validProjectId === undefined ? {} : { projectId: validProjectId }),
    ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
    ...(validRunning === undefined ? {} : { running: validRunning }),
  });

  const ctrAccessor = findAccessorProperty(rawContainer, "container");
  if (ctrAccessor !== undefined) {
    return {
      ok: "rejected",
      detail: "Container entry contains accessor property " + sanitizeDiagnostic(ctrAccessor),
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (validId === undefined) {
    return {
      ok: "rejected",
      detail: "Container entry has invalid id",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (validRunning === undefined) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " has invalid running state (must be boolean)",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (rawName !== undefined && validName === undefined) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " has invalid name (must be string)",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (rawProjectId !== undefined && validProjectId === undefined) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " has invalid projectId",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  let cleanLabels: Readonly<Record<string, string>> | undefined;
  if (rawLabels !== undefined) {
    const validatedLabels = validateStringRecord(rawLabels);
    if (!validatedLabels.ok) {
      return {
        ok: "rejected",
        detail: "Container " + validId + " has invalid labels (must be string map)",
        ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
        ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
        container: snapshot,
        rawFingerprint: safeCanonicalSerialize(rawContainer),
      };
    }
    cleanLabels = validatedLabels.value;
  }

  const hasInvalidCheckoutId = rawCheckoutId !== undefined && validCheckoutId === undefined;
  const hasInvalidCanonicalTarget = rawTarget !== undefined && validCanonicalTarget === undefined;

  const cleanSnapshot: GroupContainer = Object.freeze({
    id: validId,
    ...(validName === undefined ? {} : { name: validName }),
    ...(validProjectId === undefined ? {} : { projectId: validProjectId }),
    ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
    running: validRunning,
    ...(cleanLabels === undefined ? {} : { labels: cleanLabels }),
  });

  if (validProjectId !== undefined && validProjectId !== projectId) {
    return {
      ok: "foreign",
      value: {
        container: cleanSnapshot,
        projectId: validProjectId,
        ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
        ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
        hasInvalidCheckoutId,
        hasInvalidCanonicalTarget,
        ...(hasInvalidCheckoutId || hasInvalidCanonicalTarget
          ? { rawFingerprint: safeCanonicalSerialize(rawContainer) }
          : {}),
      },
    };
  }

  if (hasInvalidCheckoutId) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " has invalid checkoutId",
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      container: cleanSnapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (hasInvalidCanonicalTarget) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " has invalid canonicalTarget",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      container: cleanSnapshot,
      rawFingerprint: safeCanonicalSerialize(rawContainer),
    };
  }
  if (validCheckoutId === undefined && validCanonicalTarget === undefined) {
    return {
      ok: "rejected",
      detail: "Container " + validId + " lacks checkoutId and canonicalTarget ownership metadata",
      container: cleanSnapshot,
    };
  }

  const cleanContainer: ContainerEntry = Object.freeze({
    id: validId,
    ...(validName === undefined ? {} : { name: validName }),
    ...(validProjectId === undefined ? {} : { projectId: validProjectId }),
    ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
    running: validRunning,
    ...(cleanLabels === undefined ? {} : { labels: cleanLabels }),
  });

  return {
    ok: "valid",
    value: {
      container: cleanContainer,
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    },
  };
}

// Strict Pass 1 validator for EvidenceRefEntry (own data properties only, strict typeof, zero coercion).
function validateEvidenceRefEntry(rawEv: unknown): ValidateEvidenceRefResult {
  if (!isPlainRecordObject(rawEv)) {
    const rawCheckoutId = safeOwnDataProperty(rawEv, "checkoutId");
    const rawTarget = safeOwnDataProperty(rawEv, "canonicalTarget");
    const validCheckoutId = isValidCheckoutId(rawCheckoutId) ? rawCheckoutId : undefined;
    const validCanonicalTarget = isValidAbsolutePath(rawTarget)
      ? normalizeAbsolutePath(rawTarget)
      : undefined;
    return {
      ok: false,
      detail: "Evidence reference must be a plain object",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }

  const rawCheckoutId = safeOwnDataProperty(rawEv, "checkoutId");
  const rawTarget = safeOwnDataProperty(rawEv, "canonicalTarget");
  const rawPath = safeOwnDataProperty(rawEv, "path");
  const rawDigestVerified = safeOwnDataProperty(rawEv, "digestVerified");

  const validCheckoutId =
    rawCheckoutId !== undefined && isValidCheckoutId(rawCheckoutId) ? rawCheckoutId : undefined;
  const validCanonicalTarget =
    rawTarget !== undefined && isValidAbsolutePath(rawTarget)
      ? normalizeAbsolutePath(rawTarget)
      : undefined;
  const validPath = isValidAbsolutePath(rawPath) ? normalizeAbsolutePath(rawPath) : undefined;
  const validDigestVerified =
    typeof rawDigestVerified === "boolean" ? rawDigestVerified : undefined;

  const snapshot: GroupEvidenceRef = Object.freeze({
    ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
    ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    path: validPath ?? "",
    ...(validDigestVerified === undefined ? {} : { digestVerified: validDigestVerified }),
  });

  const evAccessor = findAccessorProperty(rawEv, "evidenceRef");
  if (evAccessor !== undefined) {
    return {
      ok: false,
      detail: "Evidence reference contains accessor property " + sanitizeDiagnostic(evAccessor),
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      evidenceRef: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }
  if (validPath === undefined) {
    return {
      ok: false,
      detail: "Evidence reference has invalid path",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      evidenceRef: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }
  if (rawDigestVerified !== undefined && validDigestVerified === undefined) {
    return {
      ok: false,
      detail:
        "Evidence reference " +
        sanitizeDiagnostic(validPath) +
        " has invalid digestVerified (must be boolean)",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      evidenceRef: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }
  if (rawCheckoutId !== undefined && validCheckoutId === undefined) {
    return {
      ok: false,
      detail: "Evidence reference " + sanitizeDiagnostic(validPath) + " has invalid checkoutId",
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
      evidenceRef: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }
  if (rawTarget !== undefined && validCanonicalTarget === undefined) {
    return {
      ok: false,
      detail:
        "Evidence reference " + sanitizeDiagnostic(validPath) + " has invalid canonicalTarget",
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      evidenceRef: snapshot,
      rawFingerprint: safeCanonicalSerialize(rawEv),
    };
  }
  if (validCheckoutId === undefined && validCanonicalTarget === undefined) {
    return {
      ok: false,
      detail:
        "Evidence reference " +
        sanitizeDiagnostic(validPath) +
        " lacks checkoutId and canonicalTarget ownership metadata",
      evidenceRef: snapshot,
    };
  }

  const cleanEv: EvidenceRefEntry = Object.freeze({
    ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
    ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    path: validPath,
    ...(validDigestVerified === undefined ? {} : { digestVerified: validDigestVerified }),
  });

  return {
    ok: true,
    value: {
      ev: cleanEv,
      ...(validCheckoutId === undefined ? {} : { checkoutId: validCheckoutId }),
      ...(validCanonicalTarget === undefined ? {} : { canonicalTarget: validCanonicalTarget }),
    },
  };
}

/**
 * Pure, strictly report-only join and reconciliation across Git registrations,
 * durable resource owner records, container ownership, and evidence references.
 * NEVER writes, releases, deletes, or prunes any resource or registration.
 *
 * Precondition: `options` arrays and elements are ordinary plain JSON-compatible
 * data objects (in-memory hostile `Proxy`/symbol/array-index-getter hardening is
 * deferred as a non-blocking follow-up).
 */
export function reconcileProjectResources(
  options: ReconcileProjectResourcesOptions,
): ReconcileProjectResourcesResult {
  const rawOptions: unknown = options;
  const rawCommands = safeOwnDataProperty(rawOptions, "commands");
  const rawInspect = safeOwnDataProperty(rawCommands, "inspectResource");
  const sanitizedInspect = isNonEmptySafe(rawInspect) ? sanitizeDiagnostic(rawInspect) : "";
  const hasValidInspectCommand = sanitizedInspect.length > 0;
  const inspectCommand = hasValidInspectCommand ? sanitizedInspect : "swarmready help worktree";

  if (typeof rawOptions !== "object" || rawOptions === null) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic("options must be an object; inspect with: " + inspectCommand),
    };
  }

  if (!isValidProjectId(options.projectId)) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "Invalid projectId for resource reconciliation; inspect with: " + inspectCommand,
      ),
    };
  }

  if (!hasValidInspectCommand) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "commands.inspectResource must be a non-empty safe string; inspect with: " + inspectCommand,
      ),
    };
  }

  if (
    !Array.isArray(options.registrations) ||
    !Array.isArray(options.records) ||
    !Array.isArray(options.containers) ||
    !Array.isArray(options.evidenceRefs) ||
    (options.invalidRecords !== undefined && !Array.isArray(options.invalidRecords)) ||
    (options.pathExists !== undefined && typeof options.pathExists !== "function")
  ) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "reconcileProjectResources inputs must be arrays (and pathExists a function when provided); inspect with: " +
          inspectCommand,
      ),
    };
  }

  if (!isSafeNonNegativeInteger(options.nowMs)) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "nowMs must be a finite non-negative safe integer; inspect with: " + inspectCommand,
      ),
    };
  }

  const rawGraceSeconds: unknown = options.graceSeconds;
  const graceSeconds =
    rawGraceSeconds === undefined ? defaultReconciliationGraceSeconds : rawGraceSeconds;
  if (typeof graceSeconds !== "number" || !Number.isSafeInteger(graceSeconds) || graceSeconds < 0) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "graceSeconds must be a non-negative integer; inspect with: " + inspectCommand,
      ),
    };
  }

  const graceMs = graceSeconds * 1000;
  if (!Number.isSafeInteger(graceMs)) {
    return {
      ok: false,
      reason: "reconcile-config-invalid",
      mutated: false,
      inspectCommand,
      diagnostic: sanitizeDiagnostic(
        "graceSeconds exceeds safe millisecond range; inspect with: " + inspectCommand,
      ),
    };
  }

  const pathExists = options.pathExists ?? defaultPathExists;
  const projectId = options.projectId;
  const nowMs = options.nowMs;

  const groups: JoinedGroup[] = [];
  const groupsByCheckoutId = new Map<string, JoinedGroup[]>();
  const groupsByTarget = new Map<string, JoinedGroup[]>();
  const unknownEntries: JoinedGroup[] = [];
  const unknownKeyCounts = new Map<string, number>();
  const surfacedInvalidRecords: InvalidRegistryEntry[] = [];
  const rejectedOwnershipRefs: RejectedOwnershipRef[] = [];

  const recordRejectedOwnershipRef = (
    checkoutId: string | undefined,
    canonicalTarget: string | undefined,
    detail: string,
  ): void => {
    if (checkoutId === undefined && canonicalTarget === undefined) return;
    rejectedOwnershipRefs.push({
      ...(checkoutId === undefined ? {} : { checkoutId }),
      ...(canonicalTarget === undefined ? {} : { canonicalTarget }),
      detail: sanitizeDiagnostic(detail),
    });
  };

  const indexGroup = (group: JoinedGroup, extraCheckoutIds?: ReadonlySet<string>): void => {
    if (group.checkoutId !== undefined) {
      const list = groupsByCheckoutId.get(group.checkoutId);
      if (list === undefined) groupsByCheckoutId.set(group.checkoutId, [group]);
      else if (!list.includes(group)) list.push(group);
    }
    if (extraCheckoutIds !== undefined) {
      for (const id of extraCheckoutIds) {
        const list = groupsByCheckoutId.get(id);
        if (list === undefined) groupsByCheckoutId.set(id, [group]);
        else if (!list.includes(group)) list.push(group);
      }
    }
    if (group.canonicalTarget !== undefined) {
      const list = groupsByTarget.get(group.canonicalTarget);
      if (list === undefined) groupsByTarget.set(group.canonicalTarget, [group]);
      else if (!list.includes(group)) list.push(group);
    }
  };

  const createGroup = (
    init: {
      readonly key: string;
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly repoCommon?: string;
      readonly adminDir?: string;
    },
    extraCheckoutIds?: ReadonlySet<string>,
  ): JoinedGroup => {
    const group: JoinedGroup = {
      key: init.key,
      ...(init.checkoutId === undefined ? {} : { checkoutId: init.checkoutId }),
      ...(init.canonicalTarget === undefined ? {} : { canonicalTarget: init.canonicalTarget }),
      ...(init.repoCommon === undefined ? {} : { repoCommon: init.repoCommon }),
      ...(init.adminDir === undefined ? {} : { adminDir: init.adminDir }),
      registrations: [],
      records: [],
      containers: [],
      evidenceRefs: [],
      ambiguous: false,
      ambiguityDetails: [],
      foreignCollisionDetails: [],
      duplicateRegistrations: false,
    };
    groups.push(group);
    indexGroup(group, extraCheckoutIds);
    return group;
  };

  const createUnknownGroup = (
    detail: string,
    init?: {
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly repoCommon?: string;
      readonly adminDir?: string;
      readonly registration?: GroupRegistration;
      readonly record?: ResourceOwnerRecord;
      readonly container?: GroupContainer;
      readonly evidenceRef?: GroupEvidenceRef;
      readonly rawFingerprint?: string;
    },
  ): JoinedGroup => {
    const cleanDetail = sanitizeDiagnostic(detail);
    const baseKey = "unknown:" + buildUnknownContentHash(cleanDetail, init);
    const count = (unknownKeyCounts.get(baseKey) ?? 0) + 1;
    unknownKeyCounts.set(baseKey, count);
    const key = count === 1 ? baseKey : baseKey + "#" + String(count);
    const group: JoinedGroup = {
      key,
      ...(init?.checkoutId === undefined ? {} : { checkoutId: init.checkoutId }),
      ...(init?.canonicalTarget === undefined ? {} : { canonicalTarget: init.canonicalTarget }),
      ...(init?.repoCommon === undefined ? {} : { repoCommon: init.repoCommon }),
      ...(init?.adminDir === undefined ? {} : { adminDir: init.adminDir }),
      registrations: init?.registration === undefined ? [] : [init.registration],
      records: init?.record === undefined ? [] : [init.record],
      containers: init?.container === undefined ? [] : [init.container],
      evidenceRefs: init?.evidenceRef === undefined ? [] : [init.evidenceRef],
      ambiguous: true,
      ambiguityDetails: [cleanDetail],
      foreignCollisionDetails: [],
      duplicateRegistrations: false,
    };
    unknownEntries.push(group);
    return group;
  };

  // Surface caller-provided invalid registry entries without silently dropping any.
  for (const invalid of options.invalidRecords ?? []) {
    const rawFilename = safeOwnDataProperty(invalid, "filename");
    const rawDetail = safeOwnDataProperty(invalid, "detail");
    const filenameStr = typeof rawFilename === "string" ? rawFilename : "";
    const detailStr = typeof rawDetail === "string" ? rawDetail : "Invalid registry entry metadata";
    const cleanEntry: InvalidRegistryEntry = Object.freeze({
      filename: sanitizeDiagnostic(filenameStr),
      detail: sanitizeDiagnostic(detailStr),
    });
    surfacedInvalidRecords.push(cleanEntry);
    const filenameCheckoutId = extractCheckoutIdFromRecordFilename(filenameStr);
    const unknownDetail =
      "Corrupt resource registry entry " + cleanEntry.filename + ": " + cleanEntry.detail;
    createUnknownGroup(unknownDetail, {
      ...(filenameCheckoutId === undefined ? {} : { checkoutId: filenameCheckoutId }),
      ...(typeof rawFilename === "string" && typeof rawDetail === "string"
        ? {}
        : { rawFingerprint: safeCanonicalSerialize(invalid) }),
    });
    recordRejectedOwnershipRef(filenameCheckoutId, undefined, unknownDetail);
  }

  // Pass 1: Uniform strict runtime validation across all four input types
  // (own data properties only, zero coercion) without mutating any group state.
  const validRegistrations: NormalizedRegistration[] = [];
  for (const rawReg of options.registrations) {
    const res = validateGitRegistrationEntry(rawReg);
    if (!res.ok) {
      createUnknownGroup(res.detail, {
        ...(res.checkoutId === undefined ? {} : { checkoutId: res.checkoutId }),
        ...(res.canonicalTarget === undefined ? {} : { canonicalTarget: res.canonicalTarget }),
        ...(res.repoCommon === undefined ? {} : { repoCommon: res.repoCommon }),
        ...(res.registration === undefined ? {} : { registration: res.registration }),
        rawFingerprint: res.rawFingerprint,
      });
      recordRejectedOwnershipRef(res.checkoutId, res.canonicalTarget, res.detail);
      continue;
    }
    validRegistrations.push(res.value);
  }

  const validRecords: ResourceOwnerRecord[] = [];
  for (const rawRec of options.records) {
    const res = validateResourceOwnerRecordEntry(rawRec, projectId);
    if (!res.ok) {
      surfacedInvalidRecords.push(res.invalidEntry);
      createUnknownGroup(res.detail, {
        ...(res.checkoutId === undefined ? {} : { checkoutId: res.checkoutId }),
        ...(res.canonicalTarget === undefined ? {} : { canonicalTarget: res.canonicalTarget }),
        ...(res.repoCommon === undefined ? {} : { repoCommon: res.repoCommon }),
        ...(res.adminDir === undefined ? {} : { adminDir: res.adminDir }),
        ...(res.record === undefined ? {} : { record: res.record }),
        ...(res.rawFingerprint === undefined ? {} : { rawFingerprint: res.rawFingerprint }),
      });
      recordRejectedOwnershipRef(res.checkoutId, res.canonicalTarget, res.detail);
      if (res.extraCheckoutId !== undefined) {
        recordRejectedOwnershipRef(res.extraCheckoutId, undefined, res.detail);
      }
      continue;
    }
    validRecords.push(res.record);
  }

  const validContainers: NormalizedContainer[] = [];
  const foreignContainers: NormalizedForeignContainer[] = [];
  for (const rawContainer of options.containers) {
    const res = validateContainerEntry(rawContainer, projectId);
    if (res.ok === "rejected") {
      createUnknownGroup(res.detail, {
        ...(res.checkoutId === undefined ? {} : { checkoutId: res.checkoutId }),
        ...(res.canonicalTarget === undefined ? {} : { canonicalTarget: res.canonicalTarget }),
        ...(res.container === undefined ? {} : { container: res.container }),
        ...(res.rawFingerprint === undefined ? {} : { rawFingerprint: res.rawFingerprint }),
      });
      recordRejectedOwnershipRef(res.checkoutId, res.canonicalTarget, res.detail);
      continue;
    }
    if (res.ok === "foreign") {
      foreignContainers.push(res.value);
      continue;
    }
    validContainers.push(res.value);
  }

  const validEvidence: NormalizedEvidenceRef[] = [];
  for (const rawEv of options.evidenceRefs) {
    const res = validateEvidenceRefEntry(rawEv);
    if (!res.ok) {
      createUnknownGroup(res.detail, {
        ...(res.checkoutId === undefined ? {} : { checkoutId: res.checkoutId }),
        ...(res.canonicalTarget === undefined ? {} : { canonicalTarget: res.canonicalTarget }),
        ...(res.evidenceRef === undefined ? {} : { evidenceRef: res.evidenceRef }),
        ...(res.rawFingerprint === undefined ? {} : { rawFingerprint: res.rawFingerprint }),
      });
      recordRejectedOwnershipRef(res.checkoutId, res.canonicalTarget, res.detail);
      continue;
    }
    validEvidence.push(res.value);
  }

  // Pass 2: Collect all distinct identity claims per canonicalTarget across all
  // valid inputs before building any group, guaranteeing order independence.
  const regsByTarget = new Map<string, NormalizedRegistration[]>();
  const recsByTarget = new Map<string, ResourceOwnerRecord[]>();
  const targetCheckoutClaims = new Map<string, Set<string>>();
  const targetRepoClaims = new Map<string, Set<string>>();
  const targetAdminClaims = new Map<string, Set<string>>();

  const addSetEntry = (map: Map<string, Set<string>>, key: string, value: string): void => {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(value);
  };

  for (const reg of validRegistrations) {
    const list = regsByTarget.get(reg.canonicalTarget);
    if (list === undefined) regsByTarget.set(reg.canonicalTarget, [reg]);
    else list.push(reg);
    if (reg.checkoutId !== undefined) {
      addSetEntry(targetCheckoutClaims, reg.canonicalTarget, reg.checkoutId);
    }
    if (reg.repoCommon !== undefined) {
      addSetEntry(targetRepoClaims, reg.canonicalTarget, reg.repoCommon);
    }
    if (reg.adminDir !== undefined) {
      addSetEntry(targetAdminClaims, reg.canonicalTarget, reg.adminDir);
    }
  }

  for (const rec of validRecords) {
    const list = recsByTarget.get(rec.canonicalTarget);
    if (list === undefined) recsByTarget.set(rec.canonicalTarget, [rec]);
    else list.push(rec);
    addSetEntry(targetCheckoutClaims, rec.canonicalTarget, rec.checkoutId);
    addSetEntry(targetRepoClaims, rec.canonicalTarget, rec.repoCommon);
    addSetEntry(targetAdminClaims, rec.canonicalTarget, rec.adminDir);
  }

  for (const item of validContainers) {
    if (item.canonicalTarget !== undefined && item.checkoutId !== undefined) {
      addSetEntry(targetCheckoutClaims, item.canonicalTarget, item.checkoutId);
    }
  }

  for (const item of validEvidence) {
    if (item.canonicalTarget !== undefined && item.checkoutId !== undefined) {
      addSetEntry(targetCheckoutClaims, item.canonicalTarget, item.checkoutId);
    }
  }

  // Pass 3: Build base groups for every canonicalTarget present in Git
  // registrations or durable owner records in deterministic sorted order.
  const baseTargets = uniqueSorted([...regsByTarget.keys(), ...recsByTarget.keys()]);
  for (const target of baseTargets) {
    const regs = regsByTarget.get(target) ?? [];
    const recs = recsByTarget.get(target) ?? [];
    const claimedIds = targetCheckoutClaims.get(target) ?? new Set<string>();
    const claimedRepos = targetRepoClaims.get(target) ?? new Set<string>();
    const claimedAdmins = targetAdminClaims.get(target) ?? new Set<string>();
    const prunableStates = new Set(regs.map((r) => r.raw.prunable));

    const idConflict = claimedIds.size > 1;
    const repoConflict = claimedRepos.size > 1;
    const adminConflict = claimedAdmins.size > 1;
    const prunableConflict = prunableStates.size > 1;

    const resolvedCheckoutId = claimedIds.size === 1 ? [...claimedIds][0] : undefined;
    const resolvedRepoCommon = claimedRepos.size === 1 ? [...claimedRepos][0] : undefined;
    const resolvedAdminDir = claimedAdmins.size === 1 ? [...claimedAdmins][0] : undefined;

    const group = createGroup(
      {
        key:
          resolvedCheckoutId !== undefined ? "checkout:" + resolvedCheckoutId : "target:" + target,
        ...(resolvedCheckoutId === undefined ? {} : { checkoutId: resolvedCheckoutId }),
        canonicalTarget: target,
        ...(resolvedRepoCommon === undefined ? {} : { repoCommon: resolvedRepoCommon }),
        ...(resolvedAdminDir === undefined ? {} : { adminDir: resolvedAdminDir }),
      },
      idConflict ? claimedIds : undefined,
    );
    group.duplicateRegistrations = regs.length > 1;
    for (const reg of regs) group.registrations.push(reg.raw);
    for (const rec of recs) group.records.push(rec);

    if (idConflict) {
      group.ambiguous = true;
      group.ambiguityDetails.push(
        "Multiple distinct checkoutId identities claim canonicalTarget " + target,
      );
    }
    if (repoConflict) {
      group.ambiguous = true;
      group.ambiguityDetails.push(
        "Multiple distinct repoCommon identities claim canonicalTarget " + target,
      );
    }
    if (adminConflict) {
      group.ambiguous = true;
      group.ambiguityDetails.push(
        "Duplicate Git registrations or records for " + target + " disagree on adminDir",
      );
    }
    if (prunableConflict) {
      group.ambiguous = true;
      group.ambiguityDetails.push(
        "Duplicate Git registrations for " + target + " disagree on prunable state",
      );
    }
  }

  // Pass 3.5: Pre-create orphan groups for unmatched project-owned containers
  // and evidence refs in deterministic sorted order before attaching items.
  const orphanTargets = new Set<string>();
  const orphanCheckoutIds = new Set<string>();
  for (const item of validContainers) {
    if (item.container.projectId !== projectId) continue;
    const matchesTarget =
      item.canonicalTarget !== undefined && groupsByTarget.has(item.canonicalTarget);
    const matchesId = item.checkoutId !== undefined && groupsByCheckoutId.has(item.checkoutId);
    if (matchesTarget || matchesId) continue;
    if (item.canonicalTarget !== undefined) orphanTargets.add(item.canonicalTarget);
    else if (item.checkoutId !== undefined) orphanCheckoutIds.add(item.checkoutId);
  }
  for (const item of validEvidence) {
    const matchesTarget =
      item.canonicalTarget !== undefined && groupsByTarget.has(item.canonicalTarget);
    const matchesId = item.checkoutId !== undefined && groupsByCheckoutId.has(item.checkoutId);
    if (matchesTarget || matchesId) continue;
    if (item.canonicalTarget !== undefined) orphanTargets.add(item.canonicalTarget);
    else if (item.checkoutId !== undefined) orphanCheckoutIds.add(item.checkoutId);
  }

  for (const target of uniqueSorted([...orphanTargets])) {
    const claimedIds = targetCheckoutClaims.get(target) ?? new Set<string>();
    const idConflict = claimedIds.size > 1;
    const resolvedCheckoutId = claimedIds.size === 1 ? [...claimedIds][0] : undefined;
    const group = createGroup(
      {
        key:
          resolvedCheckoutId !== undefined ? "checkout:" + resolvedCheckoutId : "target:" + target,
        ...(resolvedCheckoutId === undefined ? {} : { checkoutId: resolvedCheckoutId }),
        canonicalTarget: target,
      },
      idConflict ? claimedIds : undefined,
    );
    if (idConflict) {
      group.ambiguous = true;
      group.ambiguityDetails.push(
        "Multiple distinct checkoutId identities claim canonicalTarget " + target,
      );
    }
  }

  for (const id of uniqueSorted([...orphanCheckoutIds])) {
    if (groupsByCheckoutId.has(id)) continue;
    createGroup({ key: "checkout:" + id, checkoutId: id });
  }

  for (const [id, matchedGroups] of Array.from(groupsByCheckoutId)) {
    if (matchedGroups.length > 1) {
      for (const g of matchedGroups) {
        if (g.canonicalTarget !== undefined) {
          g.key = "target:" + g.canonicalTarget;
        }
        g.ambiguous = true;
        g.ambiguityDetails.push("Multiple checkout identities share checkoutId " + id);
      }
    }
  }

  // Strictly read-only lookup for attaching containers and evidence refs.
  const matchExistingGroup = (
    checkoutId: string | undefined,
    canonicalTarget: string | undefined,
  ):
    | { readonly status: "matched"; readonly group: JoinedGroup }
    | { readonly status: "none" }
    | {
        readonly status: "ambiguous";
        readonly detail: string;
        readonly affectedGroups: readonly JoinedGroup[];
      } => {
    const idMatches = checkoutId === undefined ? [] : (groupsByCheckoutId.get(checkoutId) ?? []);
    const targetMatches =
      canonicalTarget === undefined ? [] : (groupsByTarget.get(canonicalTarget) ?? []);
    const affectedGroups = [...new Set([...idMatches, ...targetMatches])];

    if (checkoutId !== undefined && canonicalTarget !== undefined) {
      if (idMatches.length > 1 || targetMatches.length > 1) {
        return {
          status: "ambiguous",
          detail: "Multiple checkout identities match provided checkoutId/canonicalTarget",
          affectedGroups,
        };
      }
      const gId = idMatches[0];
      const gTarget = targetMatches[0];
      if (gId !== undefined && gTarget !== undefined) {
        if (gId !== gTarget) {
          return {
            status: "ambiguous",
            detail: "checkoutId and canonicalTarget point to different checkout identities",
            affectedGroups,
          };
        }
        return { status: "matched", group: gId };
      }
      if (gId !== undefined) {
        if (gId.canonicalTarget !== undefined && gId.canonicalTarget !== canonicalTarget) {
          return {
            status: "ambiguous",
            detail: "canonicalTarget disagrees with checkoutId group target",
            affectedGroups,
          };
        }
        return { status: "matched", group: gId };
      }
      if (gTarget !== undefined) {
        if (gTarget.checkoutId !== undefined && gTarget.checkoutId !== checkoutId) {
          return {
            status: "ambiguous",
            detail: "checkoutId disagrees with canonicalTarget group checkoutId",
            affectedGroups,
          };
        }
        return { status: "matched", group: gTarget };
      }
      return { status: "none" };
    }

    if (checkoutId !== undefined) {
      if (idMatches.length === 1) return { status: "matched", group: idMatches[0] as JoinedGroup };
      if (idMatches.length > 1) {
        return {
          status: "ambiguous",
          detail: "Multiple checkout identities share checkoutId " + checkoutId,
          affectedGroups,
        };
      }
      return { status: "none" };
    }

    if (canonicalTarget !== undefined) {
      if (targetMatches.length === 1) {
        return { status: "matched", group: targetMatches[0] as JoinedGroup };
      }
      if (targetMatches.length > 1) {
        return {
          status: "ambiguous",
          detail: "Multiple checkout identities share canonicalTarget " + canonicalTarget,
          affectedGroups,
        };
      }
      return { status: "none" };
    }

    return {
      status: "ambiguous",
      detail: "Resource has neither checkoutId nor canonicalTarget",
      affectedGroups,
    };
  };

  // Pass 4: Attach ContainerEntry items without mutating group identity fields.
  for (const item of validContainers) {
    const match = matchExistingGroup(item.checkoutId, item.canonicalTarget);
    if (match.status === "ambiguous") {
      const detail = "Container " + item.container.id + ": " + match.detail;
      for (const affected of match.affectedGroups) {
        affected.ambiguous = true;
        affected.ambiguityDetails.push(detail);
      }
      createUnknownGroup(detail, {
        ...(item.checkoutId === undefined ? {} : { checkoutId: item.checkoutId }),
        ...(item.canonicalTarget === undefined ? {} : { canonicalTarget: item.canonicalTarget }),
        container: item.container,
      });
      continue;
    }
    if (match.status === "matched") {
      match.group.containers.push(item.container);
      continue;
    }
    createUnknownGroup(
      "Unmatched container " + item.container.id + " lacks matching projectId and checkout record",
      {
        ...(item.checkoutId === undefined ? {} : { checkoutId: item.checkoutId }),
        ...(item.canonicalTarget === undefined ? {} : { canonicalTarget: item.canonicalTarget }),
        container: item.container,
      },
    );
  }

  // Pass 4b: Attach EvidenceRefEntry items without mutating group identity fields.
  for (const item of validEvidence) {
    const match = matchExistingGroup(item.checkoutId, item.canonicalTarget);
    if (match.status === "ambiguous") {
      const detail = "Evidence reference " + sanitizeDiagnostic(item.ev.path) + ": " + match.detail;
      for (const affected of match.affectedGroups) {
        affected.ambiguous = true;
        affected.ambiguityDetails.push(detail);
      }
      createUnknownGroup(detail, {
        ...(item.checkoutId === undefined ? {} : { checkoutId: item.checkoutId }),
        ...(item.canonicalTarget === undefined ? {} : { canonicalTarget: item.canonicalTarget }),
        evidenceRef: item.ev,
      });
      continue;
    }
    if (match.status === "matched") {
      match.group.evidenceRefs.push(item.ev);
      continue;
    }
    createUnknownGroup(
      "Evidence reference " + sanitizeDiagnostic(item.ev.path) + " could not be matched",
      {
        ...(item.checkoutId === undefined ? {} : { checkoutId: item.checkoutId }),
        ...(item.canonicalTarget === undefined ? {} : { canonicalTarget: item.canonicalTarget }),
        evidenceRef: item.ev,
      },
    );
  }

  // Pass 4c: Detect foreign-project container collisions against built groups (F5).
  for (const foreign of foreignContainers) {
    const validId = foreign.checkoutId !== undefined;
    const normTarget = foreign.canonicalTarget;
    const collidingGroups = new Set<JoinedGroup>();
    if (validId) {
      for (const g of groupsByCheckoutId.get(foreign.checkoutId) ?? []) collidingGroups.add(g);
    }
    if (normTarget !== undefined) {
      for (const g of groupsByTarget.get(normTarget) ?? []) collidingGroups.add(g);
    }
    if (collidingGroups.size > 0) {
      const foreignProjectLabel = sanitizeDiagnostic(foreign.projectId);
      const invalidField = foreign.hasInvalidCheckoutId
        ? "checkoutId"
        : foreign.hasInvalidCanonicalTarget
          ? "canonicalTarget"
          : undefined;
      const unknownDetail =
        invalidField === undefined
          ? "Container " +
            foreign.container.id +
            " belongs to project " +
            foreignProjectLabel +
            " but collides with checkout identity in " +
            projectId
          : "Container " +
            foreign.container.id +
            " belongs to project " +
            foreignProjectLabel +
            " with invalid " +
            invalidField +
            " while colliding with checkout identity in " +
            projectId;
      createUnknownGroup(unknownDetail, {
        ...(validId ? { checkoutId: foreign.checkoutId } : {}),
        ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
        container: foreign.container,
        ...(foreign.rawFingerprint === undefined ? {} : { rawFingerprint: foreign.rawFingerprint }),
      });
      for (const g of collidingGroups) {
        if (invalidField !== undefined) {
          g.ambiguous = true;
          g.ambiguityDetails.push(
            sanitizeDiagnostic(
              "Foreign-project container " +
                foreign.container.id +
                " (" +
                foreignProjectLabel +
                ") has invalid " +
                invalidField +
                " while referencing checkout identity",
            ),
          );
        } else {
          g.foreignCollisionDetails.push(
            "Foreign-project container " +
              foreign.container.id +
              " (" +
              foreignProjectLabel +
              ") collides with checkout identity",
          );
        }
      }
    }
  }

  // Pass 4d: Mark groups reached by valid identity keys on rejected entries as ambiguous
  // without attributing the rejected resource to those groups or losing its diagnostic.
  for (const ref of rejectedOwnershipRefs) {
    const affectedGroups = new Set<JoinedGroup>();
    if (ref.checkoutId !== undefined) {
      for (const g of groupsByCheckoutId.get(ref.checkoutId) ?? []) affectedGroups.add(g);
    }
    if (ref.canonicalTarget !== undefined) {
      for (const g of groupsByTarget.get(ref.canonicalTarget) ?? []) affectedGroups.add(g);
    }
    for (const g of affectedGroups) {
      g.ambiguous = true;
      g.ambiguityDetails.push(ref.detail);
    }
  }

  // Phase 5: Classify every joined group deterministically (strictly report-only).
  const allGroups = [...groups, ...unknownEntries];
  const entries: ReconciledResourceEntry[] = [];
  let healthyCount = 0;
  let prunableWithinGraceCount = 0;
  let prunableEligibleReviewCount = 0;
  let orphanLiveResourcesCount = 0;
  let ownershipUnknownCount = 0;

  for (const group of allGroups) {
    let checkoutDirExists = false;
    let pathCheckFailed = false;
    if (group.canonicalTarget !== undefined) {
      try {
        checkoutDirExists = pathExists(group.canonicalTarget) === true;
      } catch {
        pathCheckFailed = true;
      }
    }

    const registrationPresent = group.registrations.length > 0;
    const prunable = group.registrations.some((r) => r.prunable === true);
    const prunableReasons = uniqueSorted(
      group.registrations
        .map((r) =>
          typeof r.prunableReason === "string" && r.prunableReason !== ""
            ? sanitizeDiagnostic(r.prunableReason)
            : "",
        )
        .filter((s) => s !== ""),
    );
    const prunableReason = prunableReasons[0];

    const sortedAmbiguityDetails = uniqueSorted(group.ambiguityDetails);
    const sortedForeignCollisions = uniqueSorted(group.foreignCollisionDetails);

    const recordCheckoutIds = uniqueSorted(group.records.map((r) => r.checkoutId));
    const recordStatuses = Object.freeze(
      [...new Set(group.records.map((r) => r.status))].sort(cmpAscii),
    );
    const runningContainers = group.containers.filter((c) => c.running === true);
    const stoppedContainers = group.containers.filter((c) => c.running === false);
    const containerIds = uniqueSorted(group.containers.map((c) => c.id).filter((id) => id !== ""));
    const runningContainerIds = uniqueSorted(
      runningContainers.map((c) => c.id).filter((id) => id !== ""),
    );
    const stoppedContainerIds = uniqueSorted(
      stoppedContainers.map((c) => c.id).filter((id) => id !== ""),
    );
    const evidencePaths = uniqueSorted(
      group.evidenceRefs.map((e) => e.path).filter((p) => p !== ""),
    );

    const hasDurableRecord = group.records.length > 0;
    const hasRunningContainer = runningContainers.length > 0;
    const hasAnyContainer = group.containers.length > 0;
    const hasEvidenceRef = group.evidenceRefs.length > 0;

    // Safely compute missingAtMs and age from injectable nowMs (never wall clock).
    let missingAtMs: number | undefined;
    let missingAtUnknownOrInvalid = false;
    for (const reg of group.registrations) {
      if (!isSafeNonNegativeInteger(reg.missingAtMs)) {
        missingAtUnknownOrInvalid = true;
        missingAtMs = undefined;
        break;
      }
      const normalizedTs = reg.missingAtMs === 0 ? 0 : reg.missingAtMs;
      if (missingAtMs === undefined || normalizedTs > missingAtMs) {
        missingAtMs = normalizedTs;
      }
    }

    let missingAgeMs: number | undefined;
    let graceRemainingMs: number | undefined;
    let pastGrace = false;
    if (prunable || (registrationPresent && !checkoutDirExists)) {
      if (missingAtUnknownOrInvalid || missingAtMs === undefined) {
        // Unknown or invalid missingAtMs fails closed inside grace window even when graceSeconds === 0.
        missingAgeMs = undefined;
        graceRemainingMs = graceMs;
        pastGrace = false;
      } else if (missingAtMs > nowMs) {
        // Future timestamp fails closed inside grace window.
        missingAgeMs = 0;
        graceRemainingMs = graceMs;
        pastGrace = false;
      } else {
        missingAgeMs = nowMs - missingAtMs;
        graceRemainingMs = Math.max(0, graceMs - missingAgeMs);
        pastGrace = missingAgeMs >= graceMs;
      }
    }

    let classification: ReconcileClassification;
    let reason: ReconcileReason | undefined;
    let diagnostic: string;
    const label = group.canonicalTarget ?? group.checkoutId ?? group.key;

    if (group.ambiguous || pathCheckFailed) {
      classification = "ownership-unknown";
      reason = "resource-ownership-unknown";
      ownershipUnknownCount += 1;
      const detail = pathCheckFailed
        ? "Cannot verify checkout directory existence for " + label
        : (sortedAmbiguityDetails[0] ??
          "Cannot unambiguously match resource ownership for " + label);
      diagnostic = sanitizeDiagnostic(detail + "; inspect with: " + inspectCommand);
    } else if (registrationPresent && !prunable && checkoutDirExists) {
      classification = "healthy";
      reason = undefined;
      healthyCount += 1;
      const collisionNote =
        sortedForeignCollisions.length > 0
          ? " (warning: " + sortedForeignCollisions[0] + "; inspect with: " + inspectCommand + ")"
          : "";
      diagnostic = sanitizeDiagnostic("Checkout " + label + " is healthy." + collisionNote);
    } else if (sortedForeignCollisions.length > 0) {
      classification = "ownership-unknown";
      reason = "resource-ownership-unknown";
      ownershipUnknownCount += 1;
      diagnostic = sanitizeDiagnostic(
        sortedForeignCollisions[0] + "; inspect with: " + inspectCommand,
      );
    } else if (
      hasDurableRecord ||
      hasRunningContainer ||
      hasEvidenceRef ||
      (!registrationPresent && hasAnyContainer)
    ) {
      classification = "orphan-live-resources";
      reason = "resource-orphan";
      orphanLiveResourcesCount += 1;
      const parts: string[] = [];
      if (group.records.length > 0) parts.push(String(group.records.length) + " record(s)");
      if (runningContainers.length > 0) {
        parts.push(String(runningContainers.length) + " running container(s)");
      }
      if (stoppedContainers.length > 0) {
        parts.push(String(stoppedContainers.length) + " stopped container(s)");
      }
      if (group.evidenceRefs.length > 0) {
        parts.push(String(group.evidenceRefs.length) + " evidence ref(s)");
      }
      diagnostic = sanitizeDiagnostic(
        "Orphan checkout " +
          label +
          " has " +
          parts.join(", ") +
          " (report-only; nothing released); inspect with: " +
          inspectCommand,
      );
    } else if (pastGrace) {
      classification = "prunable-eligible-review";
      reason = "prunable-registration";
      prunableEligibleReviewCount += 1;
      const stoppedNote =
        stoppedContainers.length > 0
          ? " (" + String(stoppedContainers.length) + " stopped container(s) still present)"
          : "";
      diagnostic = sanitizeDiagnostic(
        "Prunable registration " +
          label +
          " is past grace window with no live owned resources" +
          stoppedNote +
          " (report-only; not pruned); inspect with: " +
          inspectCommand,
      );
    } else {
      classification = "prunable-within-grace";
      reason = "prunable-registration";
      prunableWithinGraceCount += 1;
      diagnostic = sanitizeDiagnostic(
        "Prunable registration " +
          label +
          " is within grace window (report-only; kept); inspect with: " +
          inspectCommand,
      );
    }

    entries.push(
      Object.freeze({
        key: group.key,
        classification,
        ...(reason === undefined ? {} : { reason }),
        projectId,
        ...(group.checkoutId === undefined ? {} : { checkoutId: group.checkoutId }),
        ...(group.canonicalTarget === undefined ? {} : { canonicalTarget: group.canonicalTarget }),
        ...(group.repoCommon === undefined ? {} : { repoCommon: group.repoCommon }),
        ...(group.adminDir === undefined ? {} : { adminDir: group.adminDir }),
        checkoutDirExists,
        registrationPresent,
        prunable,
        ...(prunableReason === undefined ? {} : { prunableReason }),
        duplicateRegistrations: group.duplicateRegistrations,
        ...(missingAtMs === undefined ? {} : { missingAtMs }),
        ...(missingAgeMs === undefined ? {} : { missingAgeMs }),
        ...(graceRemainingMs === undefined ? {} : { graceRemainingMs }),
        recordCount: group.records.length,
        recordCheckoutIds,
        recordStatuses,
        containerCount: group.containers.length,
        runningContainerCount: runningContainers.length,
        stoppedContainerCount: stoppedContainers.length,
        containerIds,
        runningContainerIds,
        stoppedContainerIds,
        evidenceCount: group.evidenceRefs.length,
        evidencePaths,
        inspectCommand,
        diagnostic,
      }),
    );
  }

  entries.sort(
    (a, b) =>
      cmpAscii(a.canonicalTarget ?? "", b.canonicalTarget ?? "") ||
      cmpAscii(a.checkoutId ?? "", b.checkoutId ?? "") ||
      cmpAscii(a.classification, b.classification) ||
      cmpAscii(a.diagnostic, b.diagnostic) ||
      cmpAscii(a.key, b.key),
  );

  surfacedInvalidRecords.sort(
    (a, b) => cmpAscii(a.filename, b.filename) || cmpAscii(a.detail, b.detail),
  );

  const counts: ReconcileCounts = Object.freeze({
    total: entries.length,
    healthy: healthyCount,
    prunableWithinGrace: prunableWithinGraceCount,
    prunableEligibleReview: prunableEligibleReviewCount,
    orphanLiveResources: orphanLiveResourcesCount,
    ownershipUnknown: ownershipUnknownCount,
    invalidRecords: surfacedInvalidRecords.length,
  });

  return Object.freeze({
    ok: true,
    projectId,
    nowMs,
    graceSeconds,
    mutated: false,
    entries: Object.freeze(entries),
    invalidRecords: Object.freeze(surfacedInvalidRecords),
    counts,
  });
}
