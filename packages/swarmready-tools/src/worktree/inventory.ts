import { readdirSync, readFileSync } from "node:fs";

import { shellQuote, ToolError, type Warning } from "../shared/output.ts";
import { actionRequired } from "./contract.ts";
import {
  createOptions,
  type Options,
  type Context,
  type Failure,
  type Pass,
  type ProcessMountSnapshotter,
} from "./gate.ts";
import { gates, gateFiles } from "./gates.generated.ts";
import { validPolicy, policyRetry } from "./gates/protected-branch.ts";
import { gitProgram, gitSelectionActive, requireProgram, withGitSelection } from "./git-program.ts";
import {
  checkoutCeiling,
  discoverGit,
  inspectGit,
  InspectionTimeoutError,
  inspectionTimeout,
  outside,
  outsideCanonicalTarget,
  type DiscoveryQuery,
  type GitInspection,
} from "./git.ts";
import {
  identitySupervisorBudgetMs,
  lookupIdentities,
  resolveIdentities,
} from "./identity-batch.ts";
import { hashPathBytes, utf8PathBytes } from "./journal.ts";
import type { DirectoryCheckOptions } from "./lock-dir.ts";
import { parseMounts, type Table } from "./mounts.ts";
import { processObservation } from "./observation.ts";
import { ownershipPass } from "./ownership.ts";
import type { StallWitnessProvider } from "./platform.ts";
import { displayIdForRecord, scanOrphanJournal } from "./recovery.ts";
import { isDetachedLinked, registrations, type Registration } from "./registrations.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  loadRepoWorktreeConfig,
  mergeRepoWorktreeConfig,
  repoConfigMissingWarning,
} from "./repo-config.ts";
import {
  reconcileProjectResources,
  type ContainerEntry,
  type EvidenceRefEntry,
  type GitRegistrationEntry,
  type ReconcileProjectResourcesResult,
} from "./resource-reconcile.ts";
import {
  listProjectResources,
  type InvalidRegistryEntry,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import { sanitizeDiagnostic, type SetupCommands } from "./setup-config.ts";
import {
  discoverWitnessScope,
  inventoryStallWitness,
  pathWitnessScope,
  repoWitnessScope,
  StalledWitnessError,
} from "./stall-witness.ts";
import { withoutWitnessContext } from "./witness-context.ts";

export function checkIndex(runtime = process.argv[0], dir = import.meta.dirname + "/gates"): void {
  // Builds regenerate the static imports. Direct source runs can outlive a branch switch.
  // scriptc keeps the source URL, but its binary must not read the build checkout.
  if (runtime === "scriptc" || !import.meta.url.endsWith(".ts")) return;
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".ts"))
    .sort();
  if (gates.length !== files.length || JSON.stringify(files) !== JSON.stringify(gateFiles))
    throw new ToolError(
      "WORKTREE_GATE_INDEX",
      "Worktree gate index is stale.",
      "Run node packages/swarmready-tools/registry.ts from the repository root.",
    );
}

export const timeoutStages = [
  "discovery",
  "repo-config",
  "identity-batch",
  "ownership-adapter",
  "ownership-pr-lookup",
  "process-scan",
  "gate-40-git-identity",
  "gate-64-tree-walk",
  "gate-80-ignored",
  "gate-200-publication",
  "gate-210-trusted-remote",
  "step5-peer-git-snapshot",
  "step6.0-seal",
  "step6.3-peer-drift",
] as const;

export type TimeoutStage = (typeof timeoutStages)[number];

export function formatTimeoutDiagnostic(
  stage: TimeoutStage,
  elapsedMs: number,
  budgetMs: number,
): string {
  const safeElapsed = Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : 0;
  const safeBudget = Number.isFinite(budgetMs) ? Math.max(0, Math.round(budgetMs)) : 0;
  const raw = "timeout: " + stage + " (" + String(safeElapsed) + "ms/" + String(safeBudget) + "ms)";
  const cleaned = sanitizeDiagnostic(raw);
  return hasUserinfo(cleaned) ? "timeout: " + stage + " (0ms/0ms)" : cleaned;
}

export function formatTimeoutComment(
  reason: string,
  diagnostic: string | undefined,
): string | undefined {
  if (reason !== "inspection-timeout" || diagnostic === undefined || diagnostic === "")
    return undefined;
  const cleaned = sanitizeDiagnostic(diagnostic);
  if (cleaned === "" || hasUserinfo(cleaned)) return undefined;
  return cleaned.startsWith("timeout: ") ? "# " + cleaned : undefined;
}

export interface GateVerdictTiming {
  readonly passStart: number;
  readonly deadlineMs?: number | undefined;
  readonly monotonic: () => number;
  readonly identityDiagnostic?: string | undefined;
  readonly onDeadlineExceeded?: (stage: TimeoutStage, elapsedMs: number, budgetMs: number) => void;
}

function gateTimeoutStage(order: number, context: Context): TimeoutStage {
  if (order === 40)
    return context.identityTimedOut === true ? "identity-batch" : "gate-40-git-identity";
  if (order === 55) return "process-scan";
  if (order === 64) return "gate-64-tree-walk";
  if (order === 80) return "gate-80-ignored";
  if (order === 200) return "gate-200-publication";
  if (order === 210) return "gate-210-trusted-remote";
  if (order >= 60 && order < 80) return "gate-64-tree-walk";
  return "gate-40-git-identity";
}

function gateFallbackBudgetMs(order: number, context: Context): number {
  if (order === 64) return context.options.walkBudgetMs ?? 1000;
  if (order === 200 || order === 210) return context.options.lookupTimeoutMs ?? 15_000;
  return inspectionTimeout;
}

export type GateVerdict =
  | { readonly verdict: "pass" }
  | {
      readonly verdict: "keep";
      readonly reason: string;
      readonly next: string;
      readonly diagnostic?: string;
    };

// Inventory and retirement use the same decision. Only an explicit pass can
// advance to retirement. Inventory still reports incomplete for a clean pass.
// Only verified candidates reach the next gate. Share a pass across bounded
// groups so every remote sees all required patterns in a single lookup.
export const gateWaveSize = 12;
const forgeGateWaveSize = 5;

export async function gateVerdicts(
  contexts: Context[],
  timing?: GateVerdictTiming,
): Promise<Map<Context, GateVerdict>> {
  const decisions = new Map<Context, GateVerdict>();
  const clock = timing?.monotonic ?? (() => performance.now());
  let deadlineExceededReported = false;
  let remaining = contexts;
  for (const gate of gates) {
    const pass: Pass = { candidates: remaining };
    const gateStart = clock();
    // Keep forge publication lookups (Gate 200) capped at 5 concurrent queries.
    const waveSize = gate.order === 200 ? forgeGateWaveSize : gateWaveSize;
    for (let i = 0; i < remaining.length; i += waveSize) {
      const group = remaining.slice(i, i + waveSize);
      await Promise.all(
        group.map(async (context) => {
          try {
            const failure = await gate.check(context, pass);
            if (failure !== undefined) {
              let diagnostic: string | undefined;
              if (failure.reason === "inspection-timeout") {
                if (
                  gate.order === 40 &&
                  context.identityTimedOut === true &&
                  timing?.identityDiagnostic !== undefined
                ) {
                  diagnostic = timing.identityDiagnostic;
                } else {
                  const stage = gateTimeoutStage(gate.order, context);
                  const elapsed =
                    timing?.deadlineMs !== undefined
                      ? clock() - timing.passStart
                      : clock() - gateStart;
                  const budget =
                    timing?.deadlineMs !== undefined
                      ? timing.deadlineMs - timing.passStart
                      : gateFallbackBudgetMs(gate.order, context);
                  diagnostic = formatTimeoutDiagnostic(stage, elapsed, budget);
                }
              }
              decisions.set(context, {
                verdict: "keep",
                reason: failure.reason,
                next: hasUserinfo(failure.next) ? "swarmready help worktree" : failure.next,
                ...(diagnostic === undefined ? {} : { diagnostic }),
              });
            }
          } catch (error) {
            const timedOut = error instanceof StalledWitnessError;
            const stage = gateTimeoutStage(gate.order, context);
            const elapsed =
              timing?.deadlineMs !== undefined ? clock() - timing.passStart : clock() - gateStart;
            const budget =
              timing?.deadlineMs !== undefined
                ? timing.deadlineMs - timing.passStart
                : gateFallbackBudgetMs(gate.order, context);
            decisions.set(context, {
              verdict: "keep",
              reason: timedOut ? "inspection-timeout" : "inspection-incomplete",
              next: hasUserinfo(context.retry) ? "swarmready help worktree" : context.retry,
              ...(timedOut ? { diagnostic: formatTimeoutDiagnostic(stage, elapsed, budget) } : {}),
            });
          }
        }),
      );
    }
    if (
      !deadlineExceededReported &&
      timing?.deadlineMs !== undefined &&
      clock() >= timing.deadlineMs
    ) {
      deadlineExceededReported = true;
      const sample = remaining[0] ?? contexts[0];
      const stage =
        sample === undefined ? "gate-40-git-identity" : gateTimeoutStage(gate.order, sample);
      timing.onDeadlineExceeded?.(
        stage,
        clock() - timing.passStart,
        timing.deadlineMs - timing.passStart,
      );
    }
    remaining = remaining.filter((c) => !decisions.has(c));
  }
  const selectionActive = gitSelectionActive();
  for (const context of remaining) {
    if (!selectionActive)
      decisions.set(context, {
        verdict: "keep",
        reason: "inspection-incomplete",
        next: hasUserinfo(context.retry) ? "swarmready help worktree" : context.retry,
      });
    else decisions.set(context, { verdict: "pass" });
  }
  return decisions;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Git in a checkout never looks above it for a repository, so a checkout
// without .git cannot borrow an ancestor's admin directory.
function scoped(git: GitInspection, path: string, target: string | undefined) {
  if (target === undefined) return git;
  return (cwd: string, args: string[]) =>
    cwd === target || cwd === path ? git(cwd, args, checkoutCeiling(target)) : git(cwd, args);
}

export type Verdict = Pick<Registration, "id" | "path" | "branch" | "head"> & {
  ownership: Context["ownership"]["mode"];
  verdict: "keep";
  reason: string;
  next: string;
  diagnostic?: string;
  secondary?: Failure;
};

export function formatInventoryRowHuman(row: Verdict): string {
  const timeoutComment = formatTimeoutComment(row.reason, row.diagnostic);
  return [
    row.verdict,
    row.id,
    row.reason,
    "ownership=" + row.ownership,
    row.next,
    ...(timeoutComment === undefined ? [] : [timeoutComment]),
    ...(row.secondary === undefined
      ? []
      : ["secondary=" + row.secondary.reason, row.secondary.next]),
  ].join(" ");
}

interface DiscoveredRegistration {
  readonly path: string;
  readonly adminDir: string | undefined;
  readonly repoCommon: string;
  readonly prunable: boolean;
}

interface DetailedInventory {
  readonly warnings: Warning[];
  readonly rows: Verdict[];
  readonly gitRegistrations: readonly DiscoveredRegistration[];
}

export interface InventoryResourceOptions {
  readonly projectId: string;
  readonly stateRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
  readonly records?: readonly ResourceOwnerRecord[];
  readonly invalidRecords?: readonly InvalidRegistryEntry[];
  readonly containers?: readonly ContainerEntry[];
  readonly evidenceRefs?: readonly EvidenceRefEntry[];
  readonly missingAtByPath?: Readonly<Record<string, number>>;
  readonly nowMs?: number;
  readonly graceSeconds?: number;
  readonly pathExists?: (path: string) => boolean;
  readonly commands: Pick<SetupCommands, "inspectResource">;
}

export interface InventoryWithResourcesResult {
  readonly verdicts: readonly Verdict[];
  readonly reconciliation: ReconcileProjectResourcesResult;
  readonly mutated: false;
}

// #584: when an incomplete process scan (with no nested-mount and no scan
// failure) kept a checkout, also inspect the working-tree gates (60..89) so
// inventory exposes the first actionable working-tree reason without altering
// the Keep verdict or running tree I/O before nested-mount.
async function secondaryWorkingTreeReasons(
  contexts: Context[],
  decisions: Map<Context, GateVerdict>,
): Promise<Map<Context, Failure>> {
  const secondary = new Map<Context, Failure>();
  let remaining = contexts.filter((context) => {
    const decision = decisions.get(context);
    return (
      decision?.verdict === "keep" &&
      decision.reason === "unknown-checkout-process" &&
      context.processScanAllowsSecondary === true &&
      context.target !== undefined &&
      context.admin !== undefined
    );
  });
  if (remaining.length === 0) return secondary;
  const treeGates = gates.filter((gate) => gate.order >= 60 && gate.order < 90);
  for (const gate of treeGates) {
    if (remaining.length === 0) break;
    const pass: Pass = { candidates: remaining };
    for (let i = 0; i < remaining.length; i += gateWaveSize) {
      const group = remaining.slice(i, i + gateWaveSize);
      await Promise.all(
        group.map(async (context) => {
          try {
            const failure = await gate.check(context, pass);
            if (failure !== undefined)
              secondary.set(context, {
                reason: failure.reason,
                next: hasUserinfo(failure.next) ? "swarmready help worktree" : failure.next,
              });
          } catch (error) {
            secondary.set(context, {
              reason:
                error instanceof StalledWitnessError
                  ? "inspection-timeout"
                  : "inspection-incomplete",
              next: hasUserinfo(context.retry) ? "swarmready help worktree" : context.retry,
            });
          }
        }),
      );
    }
    remaining = remaining.filter((context) => !secondary.has(context));
  }
  return secondary;
}

export async function inventory(options: Options, runner?: GitInspection): Promise<Verdict[]> {
  const detailed = await runDetailedInventory(options, runner);
  return detailed.rows;
}

// Strictly report-only additive helper joining Git inventory verdicts with
// project resource reconciliation (`mutated: false`, zero deletions or prunes).
export async function inventoryWithResources(
  options: Options,
  resourceOptions: InventoryResourceOptions,
  runner?: GitInspection,
): Promise<InventoryWithResourcesResult> {
  const detailed = await runDetailedInventory(options, runner);

  const missingAtByPath = resourceOptions.missingAtByPath;
  const gitRegistrations: GitRegistrationEntry[] = detailed.gitRegistrations.map(
    (reg): GitRegistrationEntry => {
      const missingAtMs =
        missingAtByPath !== undefined && Object.hasOwn(missingAtByPath, reg.path)
          ? missingAtByPath[reg.path]
          : undefined;
      return {
        path: reg.path,
        ...(reg.adminDir === undefined ? {} : { adminDir: reg.adminDir }),
        repoCommon: reg.repoCommon,
        prunable: reg.prunable,
        ...(missingAtMs === undefined ? {} : { missingAtMs }),
      };
    },
  );

  let records: readonly ResourceOwnerRecord[];
  let invalidRecords: readonly InvalidRegistryEntry[];
  if (resourceOptions.records !== undefined) {
    records = resourceOptions.records;
    invalidRecords = resourceOptions.invalidRecords ?? [];
  } else {
    const listed = listProjectResources({
      projectId: resourceOptions.projectId,
      ...(resourceOptions.stateRoot === undefined ? {} : { stateRoot: resourceOptions.stateRoot }),
      ...(resourceOptions.env === undefined ? {} : { env: resourceOptions.env }),
      ...(resourceOptions.expectedUid === undefined
        ? {}
        : { expectedUid: resourceOptions.expectedUid }),
      ...(resourceOptions.dirCheck === undefined ? {} : { dirCheck: resourceOptions.dirCheck }),
      ...(resourceOptions.allowTmpfsForTest === undefined
        ? {}
        : { allowTmpfsForTest: resourceOptions.allowTmpfsForTest }),
    });
    if (!listed.ok) {
      return {
        verdicts: detailed.rows,
        reconciliation: {
          ok: false,
          reason: "reconcile-config-invalid",
          mutated: false,
          inspectCommand: sanitizeDiagnostic(resourceOptions.commands.inspectResource),
          diagnostic: sanitizeDiagnostic(listed.detail),
        },
        mutated: false,
      };
    }
    records = listed.records;
    invalidRecords = [...listed.invalidEntries, ...(resourceOptions.invalidRecords ?? [])];
  }

  const reconciliation = reconcileProjectResources({
    projectId: resourceOptions.projectId,
    registrations: gitRegistrations,
    records,
    invalidRecords,
    containers: resourceOptions.containers ?? [],
    evidenceRefs: resourceOptions.evidenceRefs ?? [],
    nowMs: resourceOptions.nowMs ?? Date.now(),
    ...(resourceOptions.graceSeconds === undefined
      ? {}
      : { graceSeconds: resourceOptions.graceSeconds }),
    ...(resourceOptions.pathExists === undefined ? {} : { pathExists: resourceOptions.pathExists }),
    commands: resourceOptions.commands,
  });

  return {
    verdicts: detailed.rows,
    reconciliation,
    mutated: false,
  };
}

export async function runDetailedInventory(
  options: Options,
  runner?: GitInspection,
): Promise<DetailedInventory> {
  const witness = options.stallWitness ?? inventoryStallWitness();
  try {
    return await witness.wrapHelper(pathWitnessScope(process.env.PATH ?? ""), () =>
      withGitSelection<DetailedInventory>(() => inspectInventory(options, runner, witness)),
    );
  } catch (error) {
    if (error instanceof StalledWitnessError)
      throw new ToolError(
        "WORKTREE_DISCOVERY",
        "Git selection blocked by stalled witness (" + error.diagnostic + "). Keep all checkouts.",
        "Run command -v git and check each directory on PATH.",
      );
    throw error;
  }
}

async function inspectInventory(
  options: Options,
  runner: GitInspection | undefined,
  witness: StallWitnessProvider,
): Promise<DetailedInventory> {
  // pathWitnessScope(PATH) applies only to withGitSelection's git lookup.
  // Clear it immediately so discovery, ownership claim validation and repo
  // gates never inherit PATH scope (F14 per-repo isolation).
  return withoutWitnessContext(() => inspectInventoryBody(options, runner, witness));
}

async function inspectInventoryBody(
  options: Options,
  runner: GitInspection | undefined,
  witness: StallWitnessProvider,
): Promise<DetailedInventory> {
  const program = gitProgram();
  const git: GitInspection =
    runner ?? ((cwd, args, ceiling) => inspectGit(requireProgram(program), cwd, args, ceiling));
  const { repo } = options;
  const discover = (query: DiscoveryQuery) =>
    discoverGit(program, repo, options.cwd, query, runner);
  const gitRepo = "git -C " + shellQuote(repo);
  let entries: Registration[];
  let common: string;
  let cwd: string;
  try {
    ({ entries, common, cwd } = await witness.wrapHelper(discoverWitnessScope(repo), async () => {
      const discoveredEntries = registrations(await discover("registrations"));
      // Keep the original bytes. The identity lookup compares physical paths.
      const output = await discover("common-dir");
      if (output[output.length - 1] !== 10) throw new Error("Incomplete Git common directory");
      const discoveredCommon = await outside("real", utf8.decode(output.subarray(0, -1)));
      const discoveredCwd = await outside("real", options.cwd);
      return { entries: discoveredEntries, common: discoveredCommon, cwd: discoveredCwd };
    }));
  } catch (error) {
    const detail = error instanceof StalledWitnessError ? " (" + error.diagnostic + ")" : "";
    throw new ToolError(
      "WORKTREE_DISCOVERY",
      "Could not read Git registrations" + detail + ". Keep all checkouts.",
      gitRepo + " worktree list --porcelain",
    );
  }
  const repoScope = repoWitnessScope(common);
  const ownership = await ownershipPass(
    options,
    entries.find((entry) => entry.head)?.head.length ?? 0,
    witness,
    repoScope,
  );
  let mountTable: Table | undefined = options.mountTable;
  let activeContexts: Context[] = [];
  let effectiveOptions: Options | undefined;
  let processes: Context["processes"];
  if (options.processMount !== undefined) {
    let scanPromise: ReturnType<ProcessMountSnapshotter["scanBatchWithSnapshot"]> | undefined;
    const processMount = options.processMount;
    processes = async (candidates, allow) => {
      scanPromise ??= processMount.scanBatchWithSnapshot(candidates, allow);
      const scanned = await scanPromise;
      if (options.mountTable === undefined) {
        mountTable = scanned.mountTable;
        if (mountTable !== undefined) {
          if (effectiveOptions !== undefined) effectiveOptions.mountTable = mountTable;
          for (const ctx of activeContexts) ctx.mountTable = mountTable;
        }
      }
      if (process.platform === "linux" && mountTable === undefined) {
        return {
          paths: [],
          complete: false,
          partial: true,
          failure: "Unreadable or invalid /proc/self/mountinfo",
        };
      }
      return scanned.view;
    };
  } else {
    if (mountTable === undefined && process.platform === "linux") {
      try {
        mountTable = parseMounts(readFileSync("/proc/self/mountinfo", "latin1"));
      } catch {
        // Gate 50 (processObservation) handles unreadable /proc/self/mountinfo on Linux.
      }
    }
    processes = processObservation(options.processes, witness);
  }
  const effective: Options = createOptions(options);
  effective.cwd = cwd;
  effective.mountTable = mountTable;
  effectiveOptions = effective;
  const retry = policyRetry(effective);
  const safeRetry = hasUserinfo(retry) ? "swarmready help worktree" : retry;
  const listCommand = gitRepo + " worktree list --porcelain";
  const requestedPath = options.inventoryPath;
  let selectedIndex: number | undefined;
  const selectedTargetHashes = new Set<string>();
  const monotonic = options.monotonic ?? (() => performance.now());
  const passStart = monotonic();
  let activeStage: TimeoutStage = "repo-config";
  let stageStart = passStart;
  let stageBudget = inspectionTimeout;
  try {
    return await witness.wrapHelper(repoScope, async () => {
      activeStage = "repo-config";
      stageStart = monotonic();
      stageBudget = inspectionTimeout;
      const repoConfig = await loadRepoWorktreeConfig({
        repo,
        git,
        defaultBranch: options.defaultBranch,
        trustedRemotes: options.trustedRemotes,
      });
      const merged = mergeRepoWorktreeConfig(
        {
          ignored: options.ignored,
          branchPublication: options.branchPublication,
          remoteReachability: options.remoteReachability,
          detached: options.detached,
        },
        repoConfig.status === "ok" ? repoConfig.config : undefined,
      );
      if (program === undefined || !(await validPolicy(effective, git)))
        effective.defaultBranch = undefined;
      const effectiveRetry = policyRetry(effective);
      effective.ignored = merged.ignored;
      effective.branchPublication = merged.branchPublication;
      let requestedTarget:
        | {
            readonly requestedBytes: Buffer;
            readonly canonical: Buffer;
            readonly canonicalRaw: string;
            readonly requestedRaw: string;
          }
        | undefined;
      let selectedIdentityIndices: Set<number> | undefined;
      if (requestedPath !== undefined) {
        const requestedBytes = utf8PathBytes(requestedPath);
        let result: Awaited<ReturnType<typeof outsideCanonicalTarget>>;
        try {
          result = await outsideCanonicalTarget(requestedBytes);
        } catch {
          throw new ToolError(
            "WORKTREE_DISCOVERY",
            "Could not match --path to a Git registration.",
            safeRetry,
          );
        }
        const canonical = result.ok ? result.canonical : requestedBytes;
        const canonicalRaw = canonical.toString("latin1");
        const requestedRaw = requestedBytes.toString("latin1");
        requestedTarget = { requestedBytes, canonical, canonicalRaw, requestedRaw };
        selectedIdentityIndices = new Set<number>();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (
            entry !== undefined &&
            (entry.raw === canonicalRaw ||
              entry.raw === requestedRaw ||
              (entry.pathValid && entry.path === requestedPath))
          )
            selectedIdentityIndices.add(i);
        }
      } else if (options.detached === true) {
        selectedIdentityIndices = new Set<number>();
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry !== undefined && isDetachedLinked(entry)) selectedIdentityIndices.add(i);
        }
      }
      activeStage = "identity-batch";
      stageStart = monotonic();
      const identityClassifyOptions =
        selectedIdentityIndices === undefined
          ? undefined
          : { selectedIndices: selectedIdentityIndices };
      stageBudget = identitySupervisorBudgetMs(
        entries.map((entry) => entry.raw),
        common,
        identityClassifyOptions,
      );
      const lookup = (data: string[]) => lookupIdentities(data, program ?? null);
      const { targets, shared, identities } = await resolveIdentities(
        entries,
        common,
        gitRepo,
        program === undefined ? lookup : (options.identityLookup ?? lookup),
        identityClassifyOptions,
      );
      const identityDiagnostic = identities.some((id) => id.timedOut === true)
        ? formatTimeoutDiagnostic("identity-batch", monotonic() - stageStart, stageBudget)
        : undefined;
      if (requestedPath !== undefined && requestedTarget !== undefined) {
        const { canonical, canonicalRaw, requestedRaw } = requestedTarget;
        const index = entries.findIndex((entry, i) => {
          const target = targets[i];
          return (
            entry.raw === canonicalRaw ||
            entry.raw === requestedRaw ||
            target === requestedPath ||
            (target !== undefined && canonical.equals(utf8PathBytes(target)))
          );
        });
        const entry = entries[index];
        if (entry === undefined)
          throw new ToolError(
            actionRequired,
            "registration-missing: --path must match a registered worktree in --repo-dir.",
            hasUserinfo(listCommand) ? "swarmready help worktree" : listCommand,
          );
        selectedIndex = index;
        selectedTargetHashes.add(hashPathBytes(canonical));
        selectedTargetHashes.add(hashPathBytes(Buffer.from(entry.raw, "latin1")));
        const target = targets[index];
        if (target !== undefined) selectedTargetHashes.add(hashPathBytes(utf8PathBytes(target)));
      }
      const registeredPaths = [
        ...entries.filter((e) => e.pathValid).map((e) => e.path),
        ...targets.filter((t) => t !== undefined),
      ];
      const contexts = entries.map((entry, index): Context => {
        return {
          admin: undefined,
          treeConfig: undefined,
          ownership,
          processes,
          entry,
          options: effective,
          common,
          git: scoped(git, entry.path, targets[index]),
          program,
          target: targets[index],
          sharedTarget: shared[index] === true,
          candidate: identities[index]?.candidate,
          identityTimedOut: identities[index]?.timedOut === true,
          identityNext: identities[index]?.next ?? gitRepo + " worktree list --porcelain",
          registeredPaths,
          gitRepo,
          retry: effectiveRetry,
          processScanAllowsSecondary: undefined,
          forgeObservation: undefined,
          processScanObservedAt: undefined,
          mountTable,
          containerInspection: undefined,
          evidenceFiles: undefined,
          ignoredEntries: undefined,
          prunedDisposable: undefined,
          sparseSkipWorktree: undefined,
        };
      });
      const rowIndices = new Map<number, number>();
      activeContexts = contexts.filter(({ entry }, index) => {
        if (selectedIndex !== undefined && index !== selectedIndex) return false;
        if (options.detached === true && !isDetachedLinked(entry)) return false;
        rowIndices.set(index, rowIndices.size);
        return true;
      });
      activeStage = "gate-40-git-identity";
      stageStart = monotonic();
      stageBudget = inspectionTimeout;
      const decisions = await gateVerdicts(activeContexts, {
        passStart,
        deadlineMs: options.deadlineMs,
        monotonic,
        identityDiagnostic,
      });
      const secondaryReasons = await secondaryWorkingTreeReasons(activeContexts, decisions);
      const rows: Verdict[] = activeContexts.map((context): Verdict => {
        const { id, path, head, branch } = context.entry;
        const decision = decisions.get(context);
        const failure = decision?.verdict === "keep" ? decision : undefined;
        const next = failure?.next ?? "swarmready worktree contract --json";
        const secondary = secondaryReasons.get(context);
        const row: Verdict = {
          id,
          path,
          head,
          branch,
          ownership: ownership.mode,
          verdict: "keep",
          reason: failure?.reason ?? "inspection-incomplete",
          next: hasUserinfo(next) ? "swarmready help worktree" : next,
          ...(failure?.diagnostic === undefined ? {} : { diagnostic: failure.diagnostic }),
        };
        if (secondary !== undefined) row.secondary = secondary;
        return row;
      });
      const safeEffectiveRetry = hasUserinfo(effectiveRetry)
        ? "swarmready help worktree"
        : effectiveRetry;
      const journalScan = await scanOrphanJournal({
        repo: options.repo,
        commonBytes: utf8PathBytes(common),
        registered: contexts.map((context, index) => ({
          index,
          entry: context.entry,
          ...(context.target === undefined ? {} : { canonicalTarget: context.target }),
          ...(context.candidate?.admin === undefined
            ? {}
            : { canonicalAdmin: context.candidate.admin }),
        })),
        retry: safeEffectiveRetry,
        ...(options.journalDir === undefined ? {} : { journalDir: options.journalDir }),
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        ...(options.recoveryCommand === undefined ? {} : { configuredH: options.recoveryCommand }),
        ...(options.journalDirCheck === undefined ? {} : { dirCheck: options.journalDirCheck }),
        ...(options.admissionProbe === undefined ? {} : { admissionProbe: options.admissionProbe }),
        ...(options.journalLstat === undefined ? {} : { lstatBatch: options.journalLstat }),
      });
      for (const finding of journalScan.findings) {
        const registeredIndex = "registeredIndex" in finding ? finding.registeredIndex : undefined;
        if (
          selectedIndex !== undefined &&
          registeredIndex !== selectedIndex &&
          !(registeredIndex === undefined && selectedTargetHashes.has(finding.targetHash))
        )
          continue;
        let rowIndex = selectedIndex === undefined ? registeredIndex : 0;
        if (options.detached === true) {
          if (registeredIndex !== undefined) {
            rowIndex = rowIndices.get(registeredIndex);
            if (rowIndex === undefined) continue;
          } else if ("record" in finding && finding.record.branch !== null) {
            continue;
          }
        }
        const safeNext = hasUserinfo(finding.next) ? "swarmready help worktree" : finding.next;
        if (
          finding.kind === "branch-1-intact" ||
          finding.kind === "superseded" ||
          finding.kind === "admin-unverified"
        ) {
          if (rowIndex === undefined) continue;
          const existing = rows[rowIndex];
          if (existing !== undefined && existing.next === "swarmready worktree contract --json")
            rows[rowIndex] = { ...existing, next: safeNext };
          continue;
        }
        if (finding.kind === "in-progress" || finding.kind === "stat-timeout") {
          if (rowIndex !== undefined) {
            const existing = rows[rowIndex];
            if (existing !== undefined)
              rows[rowIndex] = {
                id: existing.id,
                path: existing.path,
                head: existing.head,
                branch: existing.branch,
                ownership: existing.ownership,
                verdict: "keep",
                reason: finding.reason,
                next: safeNext,
                ...(existing.secondary === undefined ? {} : { secondary: existing.secondary }),
              };
          } else {
            rows.push({
              id: displayIdForRecord(finding.record),
              path: finding.record.targetDisplay,
              head: finding.record.headOid,
              branch: finding.record.branch,
              ownership: ownership.mode,
              verdict: "keep",
              reason: finding.reason,
              next: safeNext,
            });
          }
          continue;
        }
        if (finding.kind === "recovery-required") {
          if (rowIndex !== undefined) {
            const existing = rows[rowIndex];
            if (existing !== undefined)
              rows[rowIndex] = {
                id: existing.id,
                path: existing.path,
                head: existing.head,
                branch: existing.branch,
                ownership: existing.ownership,
                verdict: "keep",
                reason: "recovery-required",
                next: safeNext,
                ...(existing.secondary === undefined ? {} : { secondary: existing.secondary }),
              };
          } else {
            rows.push({
              id: displayIdForRecord(finding.record),
              path: finding.record.targetDisplay,
              head: finding.record.headOid,
              branch: finding.record.branch,
              ownership: ownership.mode,
              verdict: "keep",
              reason: "recovery-required",
              next: safeNext,
            });
          }
          continue;
        }
        // Invalid/corrupt/foreign-owned/wrong-mode journal record.
        rows.push({
          id: "journal~" + finding.targetHash.slice(0, 12),
          path: finding.journalPath,
          head: "",
          branch: null,
          ownership: ownership.mode,
          verdict: "keep",
          reason: "recovery-required",
          next: safeNext,
        });
      }
      const gitRegistrations: DiscoveredRegistration[] = contexts.map(
        (context): DiscoveredRegistration => ({
          path: context.target ?? context.entry.path,
          adminDir: context.candidate?.admin,
          repoCommon: common,
          prunable: context.entry.prunable,
        }),
      );
      const warnings: Warning[] = merged.warning === undefined ? [] : [merged.warning];
      if (
        repoConfig.status !== "ok" &&
        repoConfig.status !== "invalid" &&
        rows.some(
          (row) =>
            row.reason === "unknown-ignored-limit" ||
            row.secondary?.reason === "unknown-ignored-limit",
        )
      )
        warnings.push(repoConfigMissingWarning(repoConfig));
      return { rows, gitRegistrations, warnings };
    });
  } catch (error) {
    const timedOut =
      error instanceof InspectionTimeoutError || error instanceof StalledWitnessError;
    if (timedOut && requestedPath !== undefined && selectedIndex === undefined)
      throw new ToolError(
        "WORKTREE_DISCOVERY",
        "Could not match --path to a Git registration.",
        safeRetry,
      );
    if (timedOut) {
      const diagnostic = formatTimeoutDiagnostic(
        activeStage,
        monotonic() - stageStart,
        stageBudget,
      );
      return {
        warnings: [],
        rows: entries
          .filter(
            (entry, index) =>
              (selectedIndex === undefined || index === selectedIndex) &&
              (options.detached !== true || isDetachedLinked(entry)),
          )
          .map(({ id, path, head, branch }): Verdict => ({
            id,
            path,
            head,
            branch,
            ownership: ownership.mode,
            verdict: "keep",
            reason: "inspection-timeout",
            next: safeRetry,
            diagnostic,
          })),
        gitRegistrations: entries.map((entry): DiscoveredRegistration => ({
          path: entry.path,
          adminDir: undefined,
          repoCommon: common,
          prunable: entry.prunable,
        })),
      };
    }
    throw error;
  }
}
