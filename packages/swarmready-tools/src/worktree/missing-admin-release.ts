import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { atomicWrite, isTimestamp, readOptional } from "../shared/files.ts";
import { ToolError } from "../shared/output.ts";
import {
  adminAdmissionKey,
  admissionTimeoutDiagnostic,
  compareAdmissionKeys,
  createLinuxAdmissionProvider,
  defaultAdmitBudgetMs,
  pathAdmissionKey,
} from "./admission.ts";
import type { RecoverReason } from "./contract.ts";
import { emptyOptions, type ProcessMountSnapshotter } from "./gate.ts";
import { discoverGit, outside, outsideBatch } from "./git.ts";
import {
  builtInRecoveryCommand,
  defaultJournalDir,
  verifyRepoJournalDirectory,
} from "./journal.ts";
import { closeOnExec, currentUid } from "./lock-dir.ts";
import {
  captureGitFilePin,
  captureTargetPin,
  readSetupOwnerReceipt,
  verifyTargetPinMatches,
  type SetupOwnerReceipt,
} from "./owner-receipt.ts";
import { ownershipPass } from "./ownership.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { registrations, type Registration } from "./registrations.ts";
import { executeReleaseHook } from "./release-hook.ts";
import {
  computeClosePlanSha256,
  defaultReleaseBudgetMs,
  executeResourceRelease,
  type ClosePlan,
  type StepReceipt,
} from "./release.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  computeProfileConfigDigest,
  isRecordOwnedByCheckout,
  readResourceRecord,
  listProjectResources,
  writeResourceRecord,
  type ReadResourceRecordOptions,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import { selectExplicitSlot, withResourcePoolLock } from "./resource-slots.ts";
import { loadSetupConfig, sanitizeDiagnostic } from "./setup-config.ts";

function usage(): never {
  throw new ToolError(
    "WORKTREE_USAGE",
    "Invalid worktree recover options.",
    "Run swarmready worktree recover --config FILE --target DIR --repo-dir DIR --ownership CONFIG. Use --ownership none for standalone repositories.",
  );
}

function parse(args: readonly string[]) {
  const options = emptyOptions(process.cwd(), process.cwd());
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === undefined || flags.has(flag)) usage();
    if (flag === "--preserve-volumes") {
      flags.set(flag, "yes");
      continue;
    }
    const value = args[++i];
    if (
      ![
        "--repo-dir",
        "--target",
        "--config",
        "--ownership",
        "--process-allowlist",
        "--user-config",
      ].includes(flag) ||
      value === undefined ||
      value === "" ||
      value.startsWith("--") ||
      hasUserinfo(value) ||
      /[\p{Cc}]/u.test(value)
    )
      usage();
    flags.set(flag, value);
  }
  const target = flags.get("--target"),
    config = flags.get("--config"),
    ownership = flags.get("--ownership"),
    allow = flags.get("--process-allowlist"),
    userConfig = flags.get("--user-config");
  if (target === undefined || config === undefined) usage();
  options.repo = resolve(flags.get("--repo-dir") ?? options.cwd);
  if (ownership !== undefined)
    options.ownership = ownership === "none" ? ownership : resolve(ownership);
  if (allow !== undefined) {
    options.processAllowlist = allow === "none" ? [] : allow.split(",");
    if (options.processAllowlist.includes("")) usage();
  }
  const loaded = loadSetupConfig(resolve(config));
  if (!loaded.ok) throw new ToolError(loaded.code, loaded.detail, loaded.next);
  return {
    options,
    target: resolve(target),
    config: loaded.config,
    preserve:
      flags.has("--preserve-volumes") || loaded.config.retire?.preserveVolumesDefault === true,
    ...(userConfig !== undefined ? { userConfigPath: resolve(userConfig) } : {}),
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Project allocators publish close-<checkoutId>.json beside the setup receipt.
// Bind the validated registry record, hook argv, ownership selectors and ordered
// resource IDs before Git administration disappears. Never infer a plan from
// a copied profile cache or accept executable steps from a checkout.
interface Allocation {
  schema: number;
  bindingSha256: string;
  volumeStepIds: string[];
  branch: string | null;
  head: string;
  recordDir: string;
  planSha256: string;
  plan: ClosePlan;
}

function privateJson(path: string): unknown {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return undefined;
  const uid = currentUid();
  if (
    uid === undefined ||
    !before.isFile() ||
    before.uid !== BigInt(uid) ||
    before.nlink !== 1n ||
    (before.mode & 0o7777n) !== 0o600n
  )
    throw Error();
  const text = readOptional(path, undefined, 65536);
  const after = lstatSync(path, { bigint: true });
  if (
    text === undefined ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.ctimeNs !== before.ctimeNs
  )
    throw Error();
  return JSON.parse(text) as unknown;
}

function allocationAt(
  path: string,
  owner: ResourceOwnerRecord,
  command: readonly string[],
): Allocation | undefined {
  try {
    const data = privateJson(path) as Allocation;
    const { plan, recordDir, head, branch, volumeStepIds, planSha256 } = data;
    if (
      data.schema !== 1 ||
      data.bindingSha256 !==
        digest({ owner, command, head, branch, recordDir, volumeStepIds, planSha256 }) ||
      typeof data.head !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(data.head) ||
      (data.branch !== null &&
        (typeof data.branch !== "string" || !data.branch || /[\p{Cc}]/u.test(data.branch))) ||
      typeof recordDir !== "string" ||
      recordDir
        .split("/")
        .some((part) => !part || part === "." || part === ".." || part === ".git") ||
      plan.ownerTarget !== owner.canonicalTarget ||
      !Array.isArray(plan.steps as unknown) ||
      !plan.steps.length ||
      plan.steps.length > 256 ||
      plan.steps.some(
        (step) =>
          step.ownerTarget !== owner.canonicalTarget ||
          typeof step.id !== "string" ||
          !/^[\w.-]{1,128}$/u.test(step.id) ||
          Object.keys(step).length !== 2,
      ) ||
      new Set(plan.steps.map((step) => step.id)).size !== plan.steps.length ||
      !Array.isArray(volumeStepIds) ||
      volumeStepIds.some((id) => !plan.steps.some((step) => step.id === id)) ||
      computeClosePlanSha256(plan) !== data.planSha256
    )
      return;
    return data;
  } catch {
    return;
  }
}

// A retry can consume only an ordered prefix from this exact allocation.
// An interrupted hook without a durable result needs manual reconciliation.
function progressAt(path: string, allocation: Allocation): StepReceipt[] {
  const file = privateJson(path) as
    | {
        schema: number;
        allocationSha256: string;
        planSha256: string;
        pending?: string;
        steps: StepReceipt[];
      }
    | undefined;
  if (file === undefined) return [];
  if (
    file.schema !== 1 ||
    file.allocationSha256 !== digest(allocation) ||
    file.planSha256 !== allocation.planSha256 ||
    file.pending !== undefined ||
    !Array.isArray(file.steps)
  )
    throw Error();
  for (const [index, item] of file.steps.entries()) {
    const step = allocation.plan.steps[index];
    if (
      !step ||
      item.id !== step.id ||
      !isTimestamp(item.updatedAt) ||
      Object.keys(item).length !== 3 ||
      !(
        item.status === "completed" ||
        (item.status === "preserved by policy" && allocation.volumeStepIds.includes(step.id)) ||
        (item.status === "blocked" && index === file.steps.length - 1)
      )
    )
      throw Error();
  }
  return file.steps;
}

function missing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function pinned(target: string, admin: string, receipt: SetupOwnerReceipt) {
  const live = captureTargetPin(target);
  if (!live.ok || !verifyTargetPinMatches(live.pin, receipt.targetPin)) return false;
  const git = captureGitFilePin(target);
  if (!git.ok || (receipt.gitFilePin && !verifyTargetPinMatches(git.pin, receipt.gitFilePin)))
    return false;
  const pointer = readOptional(join(target, ".git"), undefined, 65536)?.replace(/\r?\n$/u, "");
  return (
    pointer?.startsWith("gitdir: ") === true &&
    resolve(target, pointer.slice(8)) === admin &&
    missing(admin)
  );
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

interface Keep {
  verdict: "keep";
  reason: RecoverReason;
  message: string;
  next: string;
  mutated: boolean;
  steps: readonly StepReceipt[];
}

export async function recover(
  args: readonly string[],
  observer?: ProcessMountSnapshotter,
): Promise<Keep> {
  const input = parse(args);
  const { options, target, config, preserve } = input;
  const { repo, cwd } = options;
  const next = sanitizeDiagnostic(
    builtInRecoveryCommand({
      branch: "missingAdmin",
      journalExists: false,
      journalPath: "",
      targetPath: target,
      repoPath: repo,
      ...(config.commands.repair !== undefined ? { configuredH: config.commands.repair } : {}),
    }),
  );
  let mutated = false;
  let steps: StepReceipt[] = [];
  const keep = (reason: RecoverReason = "recovery-required", detail = ""): Keep => ({
    verdict: "keep",
    reason,
    next,
    mutated,
    steps,
    message: sanitizeDiagnostic("Checkout kept (" + reason + "). " + detail),
  });
  const intact = () =>
    keep(
      "recovery-required",
      "Use worktree retire or unforced git worktree remove for registered checkouts.",
    );
  try {
    if (
      process.platform !== "linux" ||
      inside(cwd, target) ||
      (await outside("real", target)) !== target
    )
      return keep();
    const discover = () => discoverGit(undefined, repo, cwd, "common-dir");
    const raw = await discover();
    if (raw[raw.length - 1] !== 10) return keep();
    const common = await outside(
      "real",
      new TextDecoder("utf8", { fatal: true }).decode(raw.subarray(0, -1)),
    );
    if (inside(common, target) || inside(target, common)) return keep();
    const lookup = { repoCommon: common, canonicalTarget: target };
    const setup = readSetupOwnerReceipt(lookup);
    if (setup.status !== "ok" || setup.receipt.projectId !== config.projectId) return keep();
    const { receipt } = setup;
    const admin = Buffer.from(receipt.canonicalAdminHex, "hex").toString("utf8");
    if (
      dirname(admin) !== join(common, "worktrees") ||
      admin !== join(common, "worktrees", basename(admin))
    )
      return keep();
    if (!missing(admin)) return intact();
    const list = async (): Promise<Registration | undefined> => {
      const entries = registrations(await discoverGit(undefined, repo, cwd, "registrations"));
      if (entries.some((entry) => !entry.pathValid || inside(entry.path, target))) return;
      const paths = entries.map((entry) => entry.path);
      const resolved = await outsideBatch("paths", paths);
      if (
        resolved.some((path, index) =>
          path === null ? !missing(paths[index] ?? "") : inside(path, target),
        )
      )
        return;
      if (!(await discover()).equals(raw)) return;
      return entries[0];
    };
    if (!(await list())) return intact();
    const excluded = [target, admin];
    const admission = createLinuxAdmissionProvider({ dirCheck: { excluded } });
    const keys = () => [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
    const hold = await admission.acquire(
      keys(),
      "exclusive",
      performance.now() + defaultAdmitBudgetMs,
    );
    if (!hold)
      return keep("admission-timeout", admissionTimeoutDiagnostic(admission.lockDir ?? "", keys()));
    try {
      const { profile } = config,
        hook = config.retire?.releaseHook;
      if (!profile || profile.projectId !== config.projectId || !hook) return keep();
      const projectId = profile.projectId,
        checkoutId = receipt.ownerId;
      const registry: ReadResourceRecordOptions = { projectId, checkoutId, dirCheck: { excluded } };
      const pool = await withResourcePoolLock(
        { poolId: projectId, provider: admission, commands: config.commands },
        async (poolHold) => {
          const held = async () =>
            hold.keys.length === 2 &&
            keys().every(
              (key, i) =>
                hold.keys[i] !== undefined && compareAdmissionKeys(key, hold.keys[i]) === 0,
            ) &&
            (await admission.verifyHeld(poolHold)) &&
            (await admission.verifyHeld(hold));
          const identity = { ...lookup, projectId, checkoutId, adminDir: admin };
          const owner = readResourceRecord(registry);
          if (owner.status !== "found" || !(await held())) return keep();
          const { record } = owner;
          if (
            !isRecordOwnedByCheckout(record, identity) ||
            record.adminDir !== admin ||
            record.status !== "active" ||
            !record.targetPin ||
            !verifyTargetPinMatches(record.targetPin, receipt.targetPin) ||
            !pinned(target, admin, receipt) ||
            record.configDigest !== computeProfileConfigDigest(profile)
          )
            return keep();
          const root = defaultJournalDir();
          if (root === undefined) return keep();
          const journal = dirname(setup.path);
          const close = join(journal, "close-" + checkoutId + ".json");
          const progress = join(journal, "release-" + checkoutId + ".json");
          const allocation = allocationAt(close, record, hook.command);
          if (!allocation) return keep("release-plan-invalid");
          const { plan, planSha256, branch, head } = allocation;
          const allocationSha256 = digest(allocation);
          const live = async () => {
            const current = readSetupOwnerReceipt({ ...lookup, canonicalAdmin: admin });
            const registered = readResourceRecord(registry);
            const dir = verifyRepoJournalDirectory(root, Buffer.from(common), { excluded });
            return (
              dir.ok &&
              dir.canonical === journal &&
              current.status === "ok" &&
              digest(current.receipt) === digest(receipt) &&
              registered.status === "found" &&
              digest(registered.record) === digest(record) &&
              pinned(target, admin, receipt) &&
              digest(privateJson(close)) === allocationSha256 &&
              (await held())
            );
          };
          try {
            steps = progressAt(progress, allocation);
          } catch {
            return keep("record-failed");
          }
          const deadline = performance.now() + defaultReleaseBudgetMs;
          const processMount = observer ?? createLinuxProcessMountProvider();
          const save = async (pending?: string) => {
            if (!(await live())) return false;
            return atomicWrite(
              progress,
              JSON.stringify({ schema: 1, allocationSha256, planSha256, steps, pending }) + "\n",
            );
          };
          for (const [i, step] of plan.steps.entries()) {
            if (steps[i]?.status === "completed" || steps[i]?.status === "preserved by policy")
              continue;
            if (!(await live())) return keep();
            const primary = await list();
            if (!primary) return intact();
            if (primary.head && primary.head.length !== head.length) return keep();
            const ownership = await ownershipPass(options, head.length);
            const clear = () =>
              ownership.check({
                entry: {
                  raw: Buffer.from(target).toString("latin1"),
                  path: target,
                  branch,
                  head,
                  primary: false,
                  pathValid: true,
                  valid: true,
                  locked: false,
                  prunable: false,
                  id: checkoutId,
                },
                target,
                admin,
              }) === "clear";
            if (!clear()) return keep();
            const { view, mountTable } = await processMount.scanBatchWithSnapshot(
              [{ target, admin }],
              options.processAllowlist,
            );
            if (!mountTable || view.failure !== undefined || view.partial !== false || !view.match)
              return keep();
            const match = view.match(target, options.processAllowlist, admin);
            if (
              match.active ||
              match.container === true ||
              match.nested !== undefined ||
              match.uncertain !== undefined
            )
              return keep();
            // Repeat allocation's conflict and stopped-port probes under its pool lock.
            const resources = listProjectResources({ projectId, dirCheck: { excluded } });
            if (!resources.ok || resources.invalidEntries.length > 0) return keep();
            const available = await selectExplicitSlot({
              profile,
              requestedSlot: record.slot,
              existingRecords: resources.records
                .filter((item) => item.checkoutId !== checkoutId)
                .map(({ slot, status }) => ({ slot, status })),
              commands: config.commands,
            });
            if (
              !available.ok ||
              Object.keys(available.ports).length !== Object.keys(record.ports).length ||
              Object.entries(available.ports).some(([name, port]) => record.ports[name] !== port)
            )
              return keep();
            let recordDir = target;
            for (const part of allocation.recordDir.split("/")) {
              recordDir = join(recordDir, part);
              if (!lstatSync(recordDir).isDirectory()) return keep("unsafe-record-entry");
            }
            // Run the shared preference and recursive record-directory gates without
            // dispatching executable plan steps. Only the configured JSON hook may run.
            const barrier = await executeResourceRelease({
              common,
              target,
              admin,
              admission,
              hold,
              recordDir,
              ...(input.userConfigPath !== undefined
                ? { userConfigPath: input.userConfigPath }
                : {}),
              retryCommand: next,
              resourceRetryCommand: next,
              recoveryCommand: next,
              releaseBudgetMs: deadline - performance.now(),
            });
            if (!barrier.ok)
              return keep(
                barrier.reason === "unsafe-record-entry"
                  ? "unsafe-record-entry"
                  : "recovery-required",
              );
            if (!(await list())) return intact();
            if (!clear() || !(await live()) || performance.now() >= deadline) return keep();
            let status: StepReceipt["status"] = "preserved by policy";
            if (!(preserve && allocation.volumeStepIds.includes(step.id))) {
              if (!(await save(step.id))) return keep("admission-lost");
              const result = await executeReleaseHook({
                hook,
                deadlineMs: deadline,
                plan,
                expectedPlanSha256: planSha256,
                identity,
                ownerRecord: record,
                commands: config.commands,
                preserveVolumes: preserve,
                priorReceipts: steps,
                outstandingStepIds: [step.id],
                cwd: repo,
                hasLiveOwnership: async () => clear() && (await live()),
                beforeSpawn: async () => {
                  if (!clear() || !(await live())) return false;
                  mutated = true;
                  return true;
                },
              });
              // A selected step may complete while the hook API still reports later
              // steps as outstanding. Accept only this step's receipt.
              if (
                result.stepReceipts.some(
                  (r) =>
                    r.id !== step.id &&
                    !steps.some((prior) => prior.id === r.id && prior.status === r.status),
                )
              )
                return keep("release-plan-invalid");
              const item = result.stepReceipts.find((r) => r.id === step.id);
              if (item?.status === "preserved by policy") return keep("release-plan-invalid");
              status = item?.status === "completed" ? "completed" : "blocked";
            }
            steps[i] = { id: step.id, status, updatedAt: new Date().toISOString() };
            if (!(await save())) return keep("admission-lost");
            if (status === "blocked") return keep("release-failed");
          }
          if (!(await list())) return intact();
          if (!(await live())) return keep("admission-lost");
          if (steps.some((s) => s.status === "preserved by policy")) {
            const update = writeResourceRecord({
              record: {
                ...record,
                status: "preserved-by-policy",
                updatedAt: new Date().toISOString(),
              },
              dirCheck: { excluded },
            });
            if (!update.ok) return keep("record-failed");
          } else {
            const fd = openSync(
              dirname(owner.path),
              constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec,
            );
            try {
              if (!(await live())) return keep("admission-lost");
              unlinkSync(join("/proc/self/fd", String(fd), checkoutId + ".json"));
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
          }
          mutated = true;
          return keep(
            "recovery-required",
            "Resource release recorded. Inspect the checkout before repair.",
          );
        },
      );
      return pool.ok ? pool.value : keep("admission-timeout", pool.diagnostic);
    } finally {
      await admission.release(hold);
    }
  } catch {
    return keep();
  }
}
