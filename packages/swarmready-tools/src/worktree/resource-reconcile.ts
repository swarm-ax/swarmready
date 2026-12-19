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

interface JoinedGroup {
  readonly key: string;
  checkoutId?: string;
  canonicalTarget?: string;
  repoCommon?: string;
  adminDir?: string;
  registrations: GitRegistrationEntry[];
  records: ResourceOwnerRecord[];
  containers: ContainerEntry[];
  evidenceRefs: EvidenceRefEntry[];
  ambiguous: boolean;
  ambiguityDetails: string[];
  duplicateRegistrations: boolean;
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

// Pure, strictly report-only join and reconciliation across Git registrations,
// durable resource owner records, container ownership, and evidence references.
// NEVER writes, releases, deletes, or prunes any resource or registration.
export function reconcileProjectResources(
  options: ReconcileProjectResourcesOptions,
): ReconcileProjectResourcesResult {
  const rawInspect = options.commands.inspectResource;
  const inspectCommand = isNonEmptySafe(rawInspect)
    ? sanitizeDiagnostic(rawInspect)
    : "swarmready help worktree";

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

  if (!isNonEmptySafe(rawInspect)) {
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
    typeof options.nowMs !== "number" ||
    !Number.isSafeInteger(options.nowMs) ||
    options.nowMs < 0
  ) {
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

  const graceSeconds = options.graceSeconds ?? defaultReconciliationGraceSeconds;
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
  const groupsByPair = new Map<string, JoinedGroup>();
  const unknownEntries: JoinedGroup[] = [];
  const surfacedInvalidRecords: InvalidRegistryEntry[] = [];

  let seq = 0;
  const nextKey = (prefix: string): string => {
    seq += 1;
    return prefix + ":" + String(seq).padStart(6, "0");
  };

  const indexGroup = (group: JoinedGroup): void => {
    if (group.checkoutId !== undefined) {
      const list = groupsByCheckoutId.get(group.checkoutId);
      if (list === undefined) groupsByCheckoutId.set(group.checkoutId, [group]);
      else if (!list.includes(group)) list.push(group);
    }
    if (group.canonicalTarget !== undefined) {
      const list = groupsByTarget.get(group.canonicalTarget);
      if (list === undefined) groupsByTarget.set(group.canonicalTarget, [group]);
      else if (!list.includes(group)) list.push(group);
    }
    if (group.repoCommon !== undefined && group.canonicalTarget !== undefined) {
      const pairKey = group.repoCommon + "\0" + group.canonicalTarget;
      if (!groupsByPair.has(pairKey)) groupsByPair.set(pairKey, group);
    }
  };

  const createGroup = (init: {
    readonly key: string;
    readonly checkoutId?: string;
    readonly canonicalTarget?: string;
    readonly repoCommon?: string;
    readonly adminDir?: string;
  }): JoinedGroup => {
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
      duplicateRegistrations: false,
    };
    groups.push(group);
    indexGroup(group);
    return group;
  };

  const createUnknownGroup = (
    detail: string,
    init?: {
      readonly checkoutId?: string;
      readonly canonicalTarget?: string;
      readonly repoCommon?: string;
      readonly adminDir?: string;
      readonly registration?: GitRegistrationEntry;
      readonly record?: ResourceOwnerRecord;
      readonly container?: ContainerEntry;
      readonly evidenceRef?: EvidenceRefEntry;
    },
  ): JoinedGroup => {
    const group: JoinedGroup = {
      key: nextKey("unknown"),
      ...(init?.checkoutId === undefined ? {} : { checkoutId: init.checkoutId }),
      ...(init?.canonicalTarget === undefined ? {} : { canonicalTarget: init.canonicalTarget }),
      ...(init?.repoCommon === undefined ? {} : { repoCommon: init.repoCommon }),
      ...(init?.adminDir === undefined ? {} : { adminDir: init.adminDir }),
      registrations: init?.registration === undefined ? [] : [init.registration],
      records: init?.record === undefined ? [] : [init.record],
      containers: init?.container === undefined ? [] : [init.container],
      evidenceRefs: init?.evidenceRef === undefined ? [] : [init.evidenceRef],
      ambiguous: true,
      ambiguityDetails: [sanitizeDiagnostic(detail)],
      duplicateRegistrations: false,
    };
    unknownEntries.push(group);
    return group;
  };

  // Surface caller-provided invalid registry entries without silently dropping any.
  for (const invalid of options.invalidRecords ?? []) {
    const cleanEntry: InvalidRegistryEntry = Object.freeze({
      filename: sanitizeDiagnostic(invalid.filename),
      detail: sanitizeDiagnostic(invalid.detail),
    });
    surfacedInvalidRecords.push(cleanEntry);
    createUnknownGroup(
      "Corrupt resource registry entry " + cleanEntry.filename + ": " + cleanEntry.detail,
    );
  }

  // Phase 1: Index Git registrations.
  for (const reg of options.registrations) {
    if (!isValidAbsolutePath(reg.path)) {
      createUnknownGroup("Git registration has invalid path", { registration: reg });
      continue;
    }
    const canonicalTarget = normalizeAbsolutePath(reg.path);
    let repoCommon: string | undefined;
    if (reg.repoCommon !== undefined) {
      if (!isValidAbsolutePath(reg.repoCommon)) {
        createUnknownGroup("Git registration has invalid repoCommon path", {
          canonicalTarget,
          registration: reg,
        });
        continue;
      }
      repoCommon = normalizeAbsolutePath(reg.repoCommon);
    }
    let adminDir: string | undefined;
    if (reg.adminDir !== undefined) {
      if (!isValidAbsolutePath(reg.adminDir)) {
        createUnknownGroup("Git registration has invalid adminDir path", {
          canonicalTarget,
          ...(repoCommon === undefined ? {} : { repoCommon }),
          registration: reg,
        });
        continue;
      }
      adminDir = normalizeAbsolutePath(reg.adminDir);
    }
    const checkoutId =
      repoCommon === undefined ? undefined : computeCheckoutId(canonicalTarget, repoCommon);

    let matched: JoinedGroup | undefined;
    if (repoCommon !== undefined) {
      matched = groupsByPair.get(repoCommon + "\0" + canonicalTarget);
    }
    if (matched === undefined) {
      const byTarget = groupsByTarget.get(canonicalTarget) ?? [];
      if (byTarget.length === 1) {
        const candidate = byTarget[0] as JoinedGroup;
        const repoConflict =
          repoCommon !== undefined &&
          candidate.repoCommon !== undefined &&
          candidate.repoCommon !== repoCommon;
        if (!repoConflict) {
          matched = candidate;
        } else {
          // Two registrations claim the same canonicalTarget from different repoCommons.
          candidate.ambiguous = true;
          candidate.duplicateRegistrations = true;
          candidate.ambiguityDetails.push(
            "Multiple Git registrations with different repoCommon claim " + canonicalTarget,
          );
          createUnknownGroup("Conflicting duplicate Git registration for " + canonicalTarget, {
            ...(checkoutId === undefined ? {} : { checkoutId }),
            canonicalTarget,
            ...(repoCommon === undefined ? {} : { repoCommon }),
            ...(adminDir === undefined ? {} : { adminDir }),
            registration: reg,
          });
          continue;
        }
      } else if (byTarget.length > 1) {
        createUnknownGroup("Ambiguous duplicate Git registration for " + canonicalTarget, {
          ...(checkoutId === undefined ? {} : { checkoutId }),
          canonicalTarget,
          ...(repoCommon === undefined ? {} : { repoCommon }),
          ...(adminDir === undefined ? {} : { adminDir }),
          registration: reg,
        });
        continue;
      }
    }

    if (matched === undefined) {
      const group = createGroup({
        key: checkoutId !== undefined ? "checkout:" + checkoutId : "target:" + canonicalTarget,
        ...(checkoutId === undefined ? {} : { checkoutId }),
        canonicalTarget,
        ...(repoCommon === undefined ? {} : { repoCommon }),
        ...(adminDir === undefined ? {} : { adminDir }),
      });
      group.registrations.push(reg);
      continue;
    }

    // Duplicate registration joined onto existing group.
    matched.duplicateRegistrations = true;
    const prevReg = matched.registrations[0];
    if (adminDir !== undefined && matched.adminDir !== undefined && matched.adminDir !== adminDir) {
      matched.ambiguous = true;
      matched.ambiguityDetails.push(
        "Duplicate Git registrations for " + canonicalTarget + " disagree on adminDir",
      );
    }
    if (prevReg !== undefined && prevReg.prunable !== reg.prunable) {
      matched.ambiguous = true;
      matched.ambiguityDetails.push(
        "Duplicate Git registrations for " + canonicalTarget + " disagree on prunable state",
      );
    }
    if (matched.repoCommon === undefined && repoCommon !== undefined) {
      matched.repoCommon = repoCommon;
    }
    if (matched.checkoutId === undefined && checkoutId !== undefined) {
      matched.checkoutId = checkoutId;
    }
    if (matched.adminDir === undefined && adminDir !== undefined) {
      matched.adminDir = adminDir;
    }
    matched.registrations.push(reg);
    indexGroup(matched);
  }

  // Phase 2: Join durable ResourceOwnerRecords (never drop invalid or mismatched records).
  for (let i = 0; i < options.records.length; i++) {
    const rawRec = options.records[i];
    const validated = validateResourceOwnerRecord(rawRec);
    if (!validated.ok) {
      const entry: InvalidRegistryEntry = Object.freeze({
        filename: "record[" + String(i) + "]",
        detail: sanitizeDiagnostic(validated.detail),
      });
      surfacedInvalidRecords.push(entry);
      createUnknownGroup("Invalid resource owner record: " + entry.detail);
      continue;
    }
    const rec = validated.record;
    if (rec.projectId !== projectId) {
      const entry: InvalidRegistryEntry = Object.freeze({
        filename: rec.checkoutId + ".json",
        detail: sanitizeDiagnostic(
          "Record projectId " + rec.projectId + " does not match " + projectId,
        ),
      });
      surfacedInvalidRecords.push(entry);
      createUnknownGroup("Resource owner record belongs to a different project", {
        checkoutId: rec.checkoutId,
        canonicalTarget: rec.canonicalTarget,
        repoCommon: rec.repoCommon,
        adminDir: rec.adminDir,
        record: rec,
      });
      continue;
    }

    const byId = groupsByCheckoutId.get(rec.checkoutId) ?? [];
    const byPair = groupsByPair.get(rec.repoCommon + "\0" + rec.canonicalTarget);
    const byTarget = groupsByTarget.get(rec.canonicalTarget) ?? [];

    const candidates = new Set<JoinedGroup>();
    for (const g of byId) candidates.add(g);
    if (byPair !== undefined) candidates.add(byPair);
    if (candidates.size === 0) {
      for (const g of byTarget) {
        const repoConflict = g.repoCommon !== undefined && g.repoCommon !== rec.repoCommon;
        const idConflict = g.checkoutId !== undefined && g.checkoutId !== rec.checkoutId;
        if (!repoConflict && !idConflict) {
          candidates.add(g);
        }
      }
    }

    if (candidates.size > 1) {
      for (const g of candidates) {
        g.ambiguous = true;
        g.ambiguityDetails.push(
          "Resource owner record " + rec.checkoutId + " matches multiple checkout identities",
        );
      }
      createUnknownGroup(
        "Resource owner record " + rec.checkoutId + " matches multiple checkout identities",
        {
          checkoutId: rec.checkoutId,
          canonicalTarget: rec.canonicalTarget,
          repoCommon: rec.repoCommon,
          adminDir: rec.adminDir,
          record: rec,
        },
      );
      continue;
    }

    if (candidates.size === 1) {
      const targetGroup = [...candidates][0] as JoinedGroup;
      const targetConflict =
        targetGroup.canonicalTarget !== undefined &&
        targetGroup.canonicalTarget !== rec.canonicalTarget;
      const repoConflict =
        targetGroup.repoCommon !== undefined && targetGroup.repoCommon !== rec.repoCommon;
      const idConflict =
        targetGroup.checkoutId !== undefined && targetGroup.checkoutId !== rec.checkoutId;
      if (targetConflict || repoConflict || idConflict) {
        targetGroup.ambiguous = true;
        targetGroup.ambiguityDetails.push(
          "Resource owner record " + rec.checkoutId + " conflicts with checkout identity",
        );
        targetGroup.records.push(rec);
        continue;
      }
      targetGroup.checkoutId ??= rec.checkoutId;
      targetGroup.canonicalTarget ??= rec.canonicalTarget;
      targetGroup.repoCommon ??= rec.repoCommon;
      targetGroup.adminDir ??= rec.adminDir;
      targetGroup.records.push(rec);
      indexGroup(targetGroup);
      continue;
    }

    // Check if another group already claims the same canonicalTarget with a different identity.
    if (byTarget.length > 0) {
      for (const g of byTarget) {
        g.ambiguous = true;
        g.ambiguityDetails.push(
          "Conflicting checkout identity claiming canonicalTarget " + rec.canonicalTarget,
        );
      }
      createUnknownGroup(
        "Resource owner record " +
          rec.checkoutId +
          " conflicts with another identity at " +
          rec.canonicalTarget,
        {
          checkoutId: rec.checkoutId,
          canonicalTarget: rec.canonicalTarget,
          repoCommon: rec.repoCommon,
          adminDir: rec.adminDir,
          record: rec,
        },
      );
      continue;
    }

    // No Git registration matches: durable orphan lease!
    const orphanGroup = createGroup({
      key: "checkout:" + rec.checkoutId,
      checkoutId: rec.checkoutId,
      canonicalTarget: rec.canonicalTarget,
      repoCommon: rec.repoCommon,
      adminDir: rec.adminDir,
    });
    orphanGroup.records.push(rec);
  }

  // Helper to resolve unambiguous group matches for containers & evidence refs.
  const matchExistingGroup = (
    checkoutId: string | undefined,
    canonicalTarget: string | undefined,
  ):
    | { readonly status: "matched"; readonly group: JoinedGroup }
    | { readonly status: "none" }
    | { readonly status: "ambiguous"; readonly detail: string } => {
    const idMatches = checkoutId === undefined ? [] : (groupsByCheckoutId.get(checkoutId) ?? []);
    const targetMatches =
      canonicalTarget === undefined ? [] : (groupsByTarget.get(canonicalTarget) ?? []);

    if (checkoutId !== undefined && canonicalTarget !== undefined) {
      if (idMatches.length > 1 || targetMatches.length > 1) {
        return {
          status: "ambiguous",
          detail: "Multiple checkout identities match provided checkoutId/canonicalTarget",
        };
      }
      const gId = idMatches[0];
      const gTarget = targetMatches[0];
      if (gId !== undefined && gTarget !== undefined) {
        if (gId !== gTarget) {
          return {
            status: "ambiguous",
            detail: "checkoutId and canonicalTarget point to different checkout identities",
          };
        }
        return { status: "matched", group: gId };
      }
      if (gId !== undefined) {
        if (gId.canonicalTarget !== undefined && gId.canonicalTarget !== canonicalTarget) {
          return {
            status: "ambiguous",
            detail: "canonicalTarget disagrees with checkoutId group target",
          };
        }
        return { status: "matched", group: gId };
      }
      if (gTarget !== undefined) {
        if (gTarget.checkoutId !== undefined && gTarget.checkoutId !== checkoutId) {
          return {
            status: "ambiguous",
            detail: "checkoutId disagrees with canonicalTarget group checkoutId",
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
        };
      }
      return { status: "none" };
    }

    return {
      status: "ambiguous",
      detail: "Resource has neither checkoutId nor canonicalTarget",
    };
  };

  // Phase 3: Join ContainerEntry items.
  for (const container of options.containers) {
    if (!isNonEmptySafe(container.id)) {
      createUnknownGroup("Container entry has invalid id", { container });
      continue;
    }

    const foreignProject = container.projectId !== undefined && container.projectId !== projectId;
    const rawCheckoutId = container.checkoutId;
    const rawTarget = container.canonicalTarget;

    if (foreignProject) {
      const validId = rawCheckoutId !== undefined && isValidCheckoutId(rawCheckoutId);
      const validTarget = rawTarget !== undefined && isValidAbsolutePath(rawTarget);
      const normTarget = validTarget ? normalizeAbsolutePath(rawTarget) : undefined;
      const collidesId = validId && (groupsByCheckoutId.get(rawCheckoutId)?.length ?? 0) > 0;
      const collidesTarget =
        normTarget !== undefined && (groupsByTarget.get(normTarget)?.length ?? 0) > 0;
      if (collidesId || collidesTarget) {
        createUnknownGroup(
          "Container " +
            container.id +
            " belongs to project " +
            sanitizeDiagnostic(container.projectId ?? "") +
            " but collides with checkout identity in " +
            projectId,
          {
            ...(validId ? { checkoutId: rawCheckoutId } : {}),
            ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
            container,
          },
        );
      }
      continue;
    }

    if (rawCheckoutId !== undefined && !isValidCheckoutId(rawCheckoutId)) {
      createUnknownGroup("Container " + container.id + " has invalid checkoutId", { container });
      continue;
    }
    if (rawTarget !== undefined && !isValidAbsolutePath(rawTarget)) {
      createUnknownGroup("Container " + container.id + " has invalid canonicalTarget", {
        ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
        container,
      });
      continue;
    }
    const normTarget = rawTarget === undefined ? undefined : normalizeAbsolutePath(rawTarget);

    if (rawCheckoutId === undefined && normTarget === undefined) {
      createUnknownGroup(
        "Container " + container.id + " lacks checkoutId and canonicalTarget ownership metadata",
        { container },
      );
      continue;
    }

    const match = matchExistingGroup(rawCheckoutId, normTarget);
    if (match.status === "ambiguous") {
      createUnknownGroup("Container " + container.id + ": " + match.detail, {
        ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
        ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
        container,
      });
      continue;
    }
    if (match.status === "matched") {
      if (match.group.checkoutId === undefined && rawCheckoutId !== undefined) {
        match.group.checkoutId = rawCheckoutId;
      }
      if (match.group.canonicalTarget === undefined && normTarget !== undefined) {
        match.group.canonicalTarget = normTarget;
      }
      match.group.containers.push(container);
      indexGroup(match.group);
      continue;
    }

    // No existing registration/record matches this container.
    // Only claim as project orphan when projectId explicitly matches this project.
    if (container.projectId !== projectId) {
      createUnknownGroup(
        "Unmatched container " + container.id + " lacks matching projectId and checkout record",
        {
          ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
          ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
          container,
        },
      );
      continue;
    }

    const orphanGroup = createGroup({
      key:
        rawCheckoutId !== undefined
          ? "checkout:" + rawCheckoutId
          : "target:" + (normTarget as string),
      ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
      ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
    });
    orphanGroup.containers.push(container);
  }

  // Phase 4: Join EvidenceRefEntry items.
  for (const ev of options.evidenceRefs) {
    if (!isNonEmptySafe(ev.path)) {
      createUnknownGroup("Evidence reference has invalid path", { evidenceRef: ev });
      continue;
    }
    const rawCheckoutId = ev.checkoutId;
    const rawTarget = ev.canonicalTarget;

    if (rawCheckoutId !== undefined && !isValidCheckoutId(rawCheckoutId)) {
      createUnknownGroup("Evidence reference has invalid checkoutId", { evidenceRef: ev });
      continue;
    }
    if (rawTarget !== undefined && !isValidAbsolutePath(rawTarget)) {
      createUnknownGroup("Evidence reference has invalid canonicalTarget", {
        ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
        evidenceRef: ev,
      });
      continue;
    }
    const normTarget = rawTarget === undefined ? undefined : normalizeAbsolutePath(rawTarget);

    if (rawCheckoutId === undefined && normTarget === undefined) {
      createUnknownGroup(
        "Evidence reference " +
          sanitizeDiagnostic(ev.path) +
          " lacks checkoutId and canonicalTarget ownership metadata",
        { evidenceRef: ev },
      );
      continue;
    }

    const match = matchExistingGroup(rawCheckoutId, normTarget);
    if (match.status === "ambiguous") {
      createUnknownGroup(
        "Evidence reference " + sanitizeDiagnostic(ev.path) + ": " + match.detail,
        {
          ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
          ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
          evidenceRef: ev,
        },
      );
      continue;
    }
    if (match.status === "matched") {
      if (match.group.checkoutId === undefined && rawCheckoutId !== undefined) {
        match.group.checkoutId = rawCheckoutId;
      }
      if (match.group.canonicalTarget === undefined && normTarget !== undefined) {
        match.group.canonicalTarget = normTarget;
      }
      match.group.evidenceRefs.push(ev);
      indexGroup(match.group);
      continue;
    }

    const orphanGroup = createGroup({
      key:
        rawCheckoutId !== undefined
          ? "checkout:" + rawCheckoutId
          : "target:" + (normTarget as string),
      ...(rawCheckoutId === undefined ? {} : { checkoutId: rawCheckoutId }),
      ...(normTarget === undefined ? {} : { canonicalTarget: normTarget }),
    });
    orphanGroup.evidenceRefs.push(ev);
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
    const prunable = group.registrations.some((r) => r.prunable);
    const prunableReasonRaw = group.registrations.find(
      (r) => typeof r.prunableReason === "string" && r.prunableReason !== "",
    )?.prunableReason;
    const prunableReason =
      prunableReasonRaw === undefined ? undefined : sanitizeDiagnostic(prunableReasonRaw);

    const recordCheckoutIds = uniqueSorted(group.records.map((r) => r.checkoutId));
    const recordStatuses = Object.freeze(
      [...new Set(group.records.map((r) => r.status))].sort(cmpAscii),
    );
    const runningContainers = group.containers.filter((c) => c.running);
    const stoppedContainers = group.containers.filter((c) => !c.running);
    const containerIds = uniqueSorted(group.containers.map((c) => c.id));
    const runningContainerIds = uniqueSorted(runningContainers.map((c) => c.id));
    const stoppedContainerIds = uniqueSorted(stoppedContainers.map((c) => c.id));
    const evidencePaths = uniqueSorted(group.evidenceRefs.map((e) => e.path));

    const hasDurableRecord = group.records.length > 0;
    const hasRunningContainer = runningContainers.length > 0;
    const hasAnyContainer = group.containers.length > 0;
    const hasEvidenceRef = group.evidenceRefs.length > 0;

    // Safely compute missingAtMs and age from injectable nowMs (never wall clock).
    let missingAtMs: number | undefined;
    let missingAtInvalid = false;
    for (const reg of group.registrations) {
      if (reg.missingAtMs === undefined) continue;
      if (
        typeof reg.missingAtMs !== "number" ||
        !Number.isFinite(reg.missingAtMs) ||
        reg.missingAtMs < 0
      ) {
        missingAtInvalid = true;
        break;
      }
      if (missingAtMs === undefined || reg.missingAtMs > missingAtMs) {
        missingAtMs = reg.missingAtMs;
      }
    }

    let missingAgeMs: number | undefined;
    let graceRemainingMs: number | undefined;
    let pastGrace = false;
    if (prunable || (registrationPresent && !checkoutDirExists)) {
      if (missingAtInvalid) {
        missingAgeMs = undefined;
        graceRemainingMs = graceMs;
        pastGrace = false;
      } else if (missingAtMs !== undefined && missingAtMs > nowMs) {
        // Future timestamp fails closed inside grace window.
        missingAgeMs = 0;
        graceRemainingMs = graceMs;
        pastGrace = false;
      } else {
        const effectiveMissingAt = missingAtMs ?? nowMs;
        missingAtMs = effectiveMissingAt;
        missingAgeMs = nowMs - effectiveMissingAt;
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
        : (group.ambiguityDetails[0] ??
          "Cannot unambiguously match resource ownership for " + label);
      diagnostic = sanitizeDiagnostic(detail + "; inspect with: " + inspectCommand);
    } else if (registrationPresent && !prunable && checkoutDirExists) {
      classification = "healthy";
      reason = undefined;
      healthyCount += 1;
      diagnostic = sanitizeDiagnostic("Checkout " + label + " is healthy.");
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
      diagnostic = sanitizeDiagnostic(
        "Prunable registration " +
          label +
          " is past grace window with no live owned resources (report-only; not pruned); inspect with: " +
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
