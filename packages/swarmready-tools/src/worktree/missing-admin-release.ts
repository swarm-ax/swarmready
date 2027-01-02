import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  readSync,
  renameSync,
  writeFileSync,
  type BigIntStats,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { isTimestamp } from "../shared/files.ts";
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
import { closeOnExec, currentUid, type DirectoryCheckOptions } from "./lock-dir.ts";
import {
  type InodePin,
  captureTargetPin,
  readSetupOwnerReceipt,
  verifyTargetPinMatches,
  type SetupOwnerReceipt,
} from "./owner-receipt.ts";
import { ownershipPass } from "./ownership.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { registrations, type Registration } from "./registrations.ts";
import { defaultRunReleaseHookCommand, executeReleaseHook } from "./release-hook.ts";
import {
  computeClosePlanSha256,
  defaultReleaseBudgetMs,
  executeResourceRelease,
  executeResourceReleaseWithHook,
  type ExecuteResourceReleaseWithHookOptions,
  type ExecuteResourceReleaseWithHookResult,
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
import {
  type ProjectWorktreeConfig,
  loadSetupConfig,
  sanitizeDiagnostic,
  validateSafeRelativePath,
} from "./setup-config.ts";
import { superviseProcess } from "./supervise-process.ts";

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
      /[\p{Cc}\p{Cs}]/u.test(value)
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

const safeFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec;
const directoryFlags = safeFlags | constants.O_DIRECTORY | constants.O_RDONLY;
const maxBytes = 65536;
const anchored = (fd: number, name: string) => join("/proc/self/fd", String(fd), name);

function pin(stat: BigIntStats): InodePin {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

function sameDirectory(fd: number, path: string, expected: InodePin, privateDir = true) {
  const stat = fstatSync(fd, { bigint: true });
  const uid = currentUid();
  return (
    stat.isDirectory() &&
    (!privateDir ||
      (uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o7777n) === 0o700n)) &&
    verifyTargetPinMatches(pin(stat), expected) &&
    verifyTargetPinMatches(pin(stat), pin(lstatSync(path, { bigint: true })))
  );
}

function privateFile(stat: BigIntStats) {
  const uid = currentUid();
  return (
    uid !== undefined &&
    stat.isFile() &&
    stat.uid === BigInt(uid) &&
    stat.nlink === 1n &&
    (stat.mode & 0o7777n) === 0o600n
  );
}

// Capture and read the same file descriptor, including the checkout's .git pointer.
function readPinned(path: string, git?: SetupOwnerReceipt): string | undefined {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.size > BigInt(maxBytes)) throw Error();
  const fd = openSync(path, constants.O_RDONLY | safeFlags);
  try {
    const verify = (stat: BigIntStats) => {
      if (
        !stat.isFile() ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.ctimeNs !== before.ctimeNs ||
        stat.size !== before.size ||
        (git === undefined
          ? !privateFile(stat)
          : git.gitFilePin !== undefined && !verifyTargetPinMatches(pin(stat), git.gitFilePin))
      )
        throw Error();
    };
    verify(fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length !== bytes.length - 1) throw Error();
    verify(fstatSync(fd, { bigint: true }));
    verify(lstatSync(path, { bigint: true }));
    return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
  } finally {
    closeSync(fd);
  }
}

function privateJson(path: string): unknown {
  const text = readPinned(path);
  return text === undefined ? undefined : (JSON.parse(text) as unknown);
}

function syncDirectory(fd: number) {
  try {
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EBADF" && code !== "EROFS") throw error;
  }
}

function writeProgress(dirFd: number, path: string, text: string) {
  if (Buffer.byteLength(text) > maxBytes) throw Error();
  const temp = anchored(dirFd, "." + randomUUID() + ".tmp");
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | safeFlags,
    0o600,
  );
  let renamed = false;
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
    const stat = fstatSync(fd, { bigint: true });
    const listed = lstatSync(temp, { bigint: true });
    if (
      !privateFile(stat) ||
      stat.dev !== listed.dev ||
      stat.ino !== listed.ino ||
      stat.size !== BigInt(Buffer.byteLength(text))
    )
      throw Error();
    renameSync(temp, path);
    renamed = true;
    syncDirectory(dirFd);
  } finally {
    closeSync(fd);
    if (!renamed) unlinkSync(temp);
  }
}

function exactFields(value: unknown, keys: readonly string[]): boolean {
  if (typeof value !== "object" || !value || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Object.getOwnPropertyNames(value).length === keys.length &&
    keys.every(
      (key) =>
        key !== "__proto__" &&
        key !== "constructor" &&
        key !== "prototype" &&
        Object.hasOwn(value, key),
    )
  );
}

function shortBranch(branch: unknown) {
  return (
    typeof branch === "string" &&
    branch !== "HEAD" &&
    branch !== "@" &&
    !branch.startsWith("refs/") &&
    !branch.startsWith("-") &&
    !branch.endsWith(".") &&
    !branch.includes("..") &&
    !branch.includes("@{") &&
    !/[\s\p{Cc}\p{Cs}~^:?*[\\]/u.test(branch) &&
    branch
      .split("/")
      .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

const recordDirHint =
  "Check the resource record path for missing directories, links or non-directories.";
function checkedRecordDir(target: string, relative: string): string | undefined {
  try {
    let dir = target;
    for (const part of relative.split("/")) {
      dir = join(dir, part);
      if (!lstatSync(dir).isDirectory()) return;
    }
    return dir;
  } catch {
    return;
  }
}

function allocationAt(
  path: string,
  owner: ResourceOwnerRecord,
  command: readonly string[],
): Allocation | undefined {
  try {
    const data = privateJson(path) as Allocation;
    if (
      !exactFields(data, [
        "schema",
        "bindingSha256",
        "volumeStepIds",
        "branch",
        "head",
        "recordDir",
        "planSha256",
        "plan",
      ])
    )
      return;
    const { plan, recordDir, head, branch, volumeStepIds, planSha256 } = data;
    if (
      data.schema !== 1 ||
      data.bindingSha256 !==
        digest({ owner, command, head, branch, recordDir, volumeStepIds, planSha256 }) ||
      typeof data.head !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(data.head) ||
      (branch !== null && !shortBranch(branch)) ||
      typeof recordDir !== "string" ||
      /\p{Cs}/u.test(recordDir) ||
      !validateSafeRelativePath(recordDir) ||
      !exactFields(plan, ["ownerTarget", "steps"]) ||
      plan.ownerTarget !== owner.canonicalTarget ||
      !Array.isArray(plan.steps as unknown) ||
      !plan.steps.length ||
      plan.steps.length > 256 ||
      plan.steps.some(
        (step) =>
          !exactFields(step, ["id", "ownerTarget"]) ||
          step.ownerTarget !== owner.canonicalTarget ||
          typeof step.id !== "string" ||
          !/^[\w.-]{1,128}$/u.test(step.id),
      ) ||
      new Set(plan.steps.map((step) => step.id)).size !== plan.steps.length ||
      !Array.isArray(volumeStepIds) ||
      new Set(volumeStepIds).size !== volumeStepIds.length ||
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
        steps: StepReceipt[];
      }
    | undefined;
  if (file === undefined) return [];
  if (
    !exactFields(file, ["schema", "allocationSha256", "planSha256", "steps"]) ||
    file.schema !== 1 ||
    file.allocationSha256 !== digest(allocation) ||
    file.planSha256 !== allocation.planSha256 ||
    !Array.isArray(file.steps)
  )
    throw Error();
  for (const [index, item] of file.steps.entries()) {
    const step = allocation.plan.steps[index];
    if (
      !step ||
      !exactFields(item, ["id", "status", "updatedAt"]) ||
      item.id !== step.id ||
      !isTimestamp(item.updatedAt) ||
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

function pinned(target: string, admin: string, receipt: SetupOwnerReceipt, registered = false) {
  const live = captureTargetPin(target);
  if (!live.ok || !verifyTargetPinMatches(live.pin, receipt.targetPin)) return false;
  const fd = openSync(target, directoryFlags);
  try {
    if (!sameDirectory(fd, target, live.pin, false)) return false;
    const pointer = readPinned(anchored(fd, ".git"), receipt)?.replace(/\r?\n$/u, "");
    return (
      pointer?.startsWith("gitdir: ") === true &&
      resolve(target, pointer.slice(8)) === admin &&
      (registered ? lstatSync(admin).isDirectory() : missing(admin)) &&
      sameDirectory(fd, target, live.pin, false)
    );
  } finally {
    closeSync(fd);
  }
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
  const keep = (reason: Keep["reason"], detail: string): Keep => ({
    verdict: "keep",
    reason,
    next,
    mutated,
    steps,
    message: sanitizeDiagnostic("Checkout kept (" + reason + "). " + detail),
  });
  const inspect = (detail: string) => keep("recovery-required", detail);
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
      return inspect("Run on Linux outside the canonical checkout path.");
    const discover = () => discoverGit(undefined, repo, cwd, "common-dir");
    const raw = await discover();
    if (raw[raw.length - 1] !== 10) return inspect("Verify the Git common directory.");
    const common = await outside(
      "real",
      new TextDecoder("utf8", { fatal: true }).decode(raw.subarray(0, -1)),
    );
    if (inside(common, target) || inside(target, common))
      return inspect("Keep the checkout separate from the Git common directory.");
    const lookup = { repoCommon: common, canonicalTarget: target };
    const setup = readSetupOwnerReceipt(lookup);
    if (setup.status !== "ok" || setup.receipt.projectId !== config.projectId)
      return inspect("Verify the setup owner receipt and project ID.");
    const { receipt } = setup;
    const admin = Buffer.from(receipt.canonicalAdminHex, "hex").toString("utf8");
    if (
      dirname(admin) !== join(common, "worktrees") ||
      admin !== join(common, "worktrees", basename(admin))
    )
      return inspect("Verify the recorded Git administration path.");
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
    let journalFd: number | undefined;
    try {
      const { profile } = config,
        hook = config.retire?.releaseHook;
      if (!profile || profile.projectId !== config.projectId || !hook)
        return inspect("Configure a matching project profile and release hook.");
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
          if (owner.status !== "found" || !(await held()))
            return inspect("Verify the resource owner record and admission locks.");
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
            return inspect("Verify the checkout pins, active resource owner and profile digest.");
          const root = defaultJournalDir();
          if (root === undefined) return inspect("Configure a private setup journal directory.");
          const journal = dirname(setup.path);
          const journalPin = pin(lstatSync(journal, { bigint: true }));
          const verified = () =>
            verifyRepoJournalDirectory(root, Buffer.from(common), { excluded });
          const dir = verified();
          if (!dir.ok || dir.canonical !== journal)
            return inspect("Verify the setup journal directory.");
          const fd = openSync(journal, directoryFlags);
          journalFd = fd;
          const journalHeld = () => sameDirectory(fd, journal, journalPin);
          if (!journalHeld()) return inspect("The setup journal directory changed.");
          const resourceDir = dirname(owner.path);
          const resourcePin = pin(lstatSync(resourceDir, { bigint: true }));
          const close = anchored(fd, "close-" + checkoutId + ".json");
          const progress = anchored(fd, "release-" + checkoutId + ".json");
          const allocation = allocationAt(close, record, hook.command);
          if (!allocation)
            return keep("release-plan-invalid", "Verify the allocation and its close plan.");
          const { plan, planSha256, branch, head } = allocation;
          const allocationSha256 = digest(allocation);
          const live = async () => {
            if (!(await held())) return false;
            const current = readSetupOwnerReceipt({ ...lookup, canonicalAdmin: admin });
            const registered = readResourceRecord(registry);
            const dir = verified();
            if (!dir.ok || dir.canonical !== journal || !journalHeld()) return false;
            const currentClose = privateJson(close);
            return (
              currentClose !== undefined &&
              current.status === "ok" &&
              digest(current.receipt) === digest(receipt) &&
              registered.status === "found" &&
              digest(registered.record) === digest(record) &&
              pinned(target, admin, receipt) &&
              digest(currentClose) === allocationSha256 &&
              journalHeld()
            );
          };
          try {
            steps = progressAt(progress, allocation);
          } catch {
            return keep(
              "record-failed",
              "Reconcile pending or invalid release receipts before retrying.",
            );
          }
          const deadline = performance.now() + defaultReleaseBudgetMs;
          const processMount = observer ?? createLinuxProcessMountProvider();
          const serialize = (pending?: string) =>
            JSON.stringify({ schema: 1, allocationSha256, planSha256, steps, pending }) + "\n";
          const save = (pending?: string) => writeProgress(fd, progress, serialize(pending));
          // Finalization is a separate mutation, even on a fully receipted retry.
          for (let i = 0; i <= plan.steps.length; i++) {
            const step = plan.steps[i];
            if (steps[i]?.status === "completed" || steps[i]?.status === "preserved by policy")
              continue;
            if (!(await live())) return inspect("Recheck admission, checkout pins and allocation.");
            const primary = await list();
            if (!primary) return intact();
            if (primary.head && primary.head.length !== head.length)
              return inspect("Verify the repository object format against the allocation.");
            const ownership = await ownershipPass(options, head.length);
            const recheckOwnership = () =>
              ownership.inspect({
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
                targetPin: receipt.targetPin,
                gitFilePin: receipt.gitFilePin,
              });
            const ownershipFailure = (): Keep | undefined => {
              const owned = recheckOwnership();
              if (owned.state === "clear") return undefined;
              return keep(
                "recovery-required",
                "Verify that orchestration ownership is clear before releasing resources.",
              );
            };
            const beforeScan = ownershipFailure();
            if (beforeScan !== undefined) return beforeScan;
            const { view, mountTable } = await processMount.scanBatchWithSnapshot(
              [{ target, admin }],
              options.processAllowlist,
            );
            if (!mountTable || view.failure !== undefined || view.partial !== false || !view.match)
              return inspect("Retry with a complete process and mount scan.");
            const match = view.match(target, options.processAllowlist, admin);
            if (
              match.active ||
              match.container === true ||
              match.nested !== undefined ||
              match.uncertain !== undefined
            )
              return inspect("Check for active processes, containers or nested mounts.");
            // Repeat allocation's conflict and stopped-port probes under its pool lock.
            const resources = listProjectResources({ projectId, dirCheck: { excluded } });
            if (!resources.ok || resources.invalidEntries.length > 0)
              return inspect("Inspect invalid resource registry entries.");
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
              return inspect("Check the recorded slot and ports for conflicts.");
            const recordDir = checkedRecordDir(target, allocation.recordDir);
            if (recordDir === undefined) return keep("unsafe-record-entry", recordDirHint);
            // Run the shared preference and recursive record-directory gates without
            // dispatching executable plan steps. Only the configured JSON hook may run.
            const barrier = await executeResourceRelease({
              common,
              target,
              admin,
              admission,
              hold,
              recordDir,
              recheckOwnership,
              ...(input.userConfigPath !== undefined
                ? { userConfigPath: input.userConfigPath }
                : {}),
              retryCommand: next,
              resourceRetryCommand: next,
              recoveryCommand: next,
              releaseBudgetMs: deadline - performance.now(),
            });
            if (!barrier.ok) {
              switch (barrier.reason) {
                case "unsafe-record-entry":
                  return keep(
                    barrier.reason,
                    "Inspect the resource record directory for unsafe entries.",
                  );
                case "admission-lost":
                  return keep(barrier.reason, "Reacquire checkout admission before retrying.");
                case "user-retirement-disabled":
                case "unknown-retirement-preference":
                  return keep(
                    barrier.reason,
                    "Check the user retirement preference before retrying.",
                  );
                default:
                  return inspect("The resource release safety check failed.");
              }
            }
            if (!(await list())) return intact();
            if (!(await live()))
              return keep("admission-lost", "Recheck the locks, checkout pins and allocation.");
            if (performance.now() >= deadline)
              return keep("release-failed", "The release budget expired before dispatch.");
            if (step === undefined) {
              if (steps.some((s) => s.status === "preserved by policy")) {
                const blocked = ownershipFailure();
                if (blocked !== undefined) return blocked;
                const update = writeResourceRecord({
                  record: {
                    ...record,
                    status: "preserved-by-policy",
                    updatedAt: new Date().toISOString(),
                  },
                  dirCheck: { excluded },
                });
                if (!update.ok)
                  return keep("record-failed", "Verify the preserved resource owner record.");
              } else {
                const ownerFd = openSync(resourceDir, directoryFlags);
                try {
                  if (!(await live()) || !sameDirectory(ownerFd, resourceDir, resourcePin))
                    return keep(
                      "admission-lost",
                      "Verify the resource directory and ownership before retrying.",
                    );
                  const blocked = ownershipFailure();
                  if (blocked !== undefined) return blocked;
                  unlinkSync(anchored(ownerFd, checkoutId + ".json"));
                  mutated = true;
                  syncDirectory(ownerFd);
                } finally {
                  closeSync(ownerFd);
                }
              }
              mutated = true;
              return keep(
                "recovery-required",
                "Resource release recorded. Inspect the checkout before repair.",
              );
            }
            let status: StepReceipt["status"] = "preserved by policy";
            if (!(preserve && allocation.volumeStepIds.includes(step.id))) {
              const launch = {
                dispatched: false,
                prepared: false,
                previous: undefined as string | undefined,
              };
              let blockedLaunch: Keep | undefined;
              const result = await executeReleaseHook({
                hook,
                deadlineMs: deadline,
                plan,
                expectedPlanSha256: planSha256,
                identity,
                ownerRecord: record,
                commands: config.commands,
                preserveVolumes: preserve,
                // A previous blocked receipt is not evidence about this invocation.
                priorReceipts: steps.slice(0, i),
                outstandingStepIds: [step.id],
                cwd: repo,
                hasLiveOwnership: async () => {
                  if (!(await live())) return false;
                  blockedLaunch = ownershipFailure();
                  return blockedLaunch === undefined;
                },
                beforeSpawn: async () => {
                  if (!(await live())) return false;
                  blockedLaunch = ownershipFailure();
                  return blockedLaunch === undefined;
                },
                // The runner can still time out after beforeSpawn. Once the
                // supervisor takes over, a crash requires reconciliation.
                runCommand: (ctx) =>
                  defaultRunReleaseHookCommand(
                    {
                      ...ctx,
                      supervise: (...args) => {
                        blockedLaunch = ownershipFailure();
                        if (blockedLaunch !== undefined) return Promise.resolve(undefined);
                        launch.previous = readPinned(progress);
                        launch.prepared = true;
                        save(step.id);
                        blockedLaunch = ownershipFailure();
                        if (blockedLaunch !== undefined) return Promise.resolve(undefined);
                        launch.dispatched = true;
                        mutated = true;
                        return superviseProcess(...args);
                      },
                    },
                    // The public recover command still requires the Node launcher.
                    false,
                  ),
              });
              if (!launch.dispatched) {
                // Undo only our own pending write, including a failed directory sync.
                if (launch.prepared && readPinned(progress) === serialize(step.id)) {
                  if (launch.previous === undefined) {
                    unlinkSync(progress);
                    syncDirectory(fd);
                  } else writeProgress(fd, progress, launch.previous);
                }
                if (blockedLaunch !== undefined) return blockedLaunch;
                return keep(
                  result.ok ? "release-plan-invalid" : result.reason,
                  "Release hook launch failed before dispatch. Verify ownership and the hook command.",
                );
              }
              if (!result.ok && result.status === "error")
                return keep(
                  result.reason,
                  "Reconcile the pending hook. No validated result was received.",
                );
              // A selected step may complete while the hook API still reports later
              // steps as outstanding. Accept only this step's receipt.
              if (
                result.stepReceipts.some(
                  (r) =>
                    r.id !== step.id &&
                    !steps.some((prior) => prior.id === r.id && prior.status === r.status),
                )
              )
                return keep(
                  "release-plan-invalid",
                  "Reconcile the pending hook. Its receipts contradict the plan.",
                );
              const item = result.stepReceipts.find((r) => r.id === step.id);
              if (!item || item.status === "preserved by policy")
                return keep(
                  result.ok ? "release-plan-invalid" : result.reason,
                  "Reconcile the pending hook. Its step receipt is missing or invalid.",
                );
              status = item.status;
            }
            if (!(await live()))
              return keep("admission-lost", "Recheck admission and reconcile any pending hook.");
            const afterStep = ownershipFailure();
            if (afterStep !== undefined && status === "preserved by policy") return afterStep;
            // Persist evidence of a dispatched hook even when ownership expires.
            steps[i] = { id: step.id, status, updatedAt: new Date().toISOString() };
            try {
              save();
            } catch {
              return keep("record-failed", "Reconcile the release result before retrying.");
            }
            if (afterStep !== undefined) return { ...afterStep, steps };
            if (status === "blocked")
              return keep(
                "release-failed",
                "The hook reported a blocked step. Inspect the resource before retrying.",
              );
          }
          return inspect("Verify the recorded release plan.");
        },
      );
      return pool.ok ? pool.value : keep("admission-timeout", pool.diagnostic);
    } finally {
      try {
        if (journalFd !== undefined) closeSync(journalFd);
      } finally {
        await admission.release(hold);
      }
    }
  } catch {
    return inspect("Verify repository access and recovery records before retrying.");
  }
}

export function loadRetireProject(path: string): {
  path: string;
  config: ProjectWorktreeConfig;
  unchanged: () => boolean;
} {
  const read = () => {
    let fingerprint = "";
    const loaded = loadSetupConfig(path, {
      onRead: (stat, raw) => {
        fingerprint = [
          String(stat.dev),
          String(stat.ino),
          String(stat.uid),
          String(stat.mode),
          String(stat.nlink),
          String(stat.size),
          String(stat.mtimeNs),
          String(stat.ctimeNs),
          createHash("sha256").update(raw).digest("hex"),
        ].join("/");
      },
    });
    return { loaded, fingerprint };
  };
  const { loaded, fingerprint } = read();
  if (!loaded.ok) throw new ToolError(loaded.code, loaded.detail, loaded.next);
  const unchanged = () => {
    const current = read();
    return current.loaded.ok && current.fingerprint === fingerprint;
  };
  if (!unchanged())
    throw new ToolError(
      "WORKTREE_CONFIG",
      "Project configuration changed.",
      "Retry with a stable --config file.",
    );
  return { path, config: loaded.config, unchanged };
}

type RegisteredRelease = Pick<
  ExecuteResourceReleaseWithHookOptions,
  | "journalDir"
  | "journalDirCheck"
  | "env"
  | "common"
  | "target"
  | "admin"
  | "admission"
  | "hold"
  | "cwd"
  | "automatic"
  | "preferenceCommand"
  | "userConfigPath"
  | "releaseBudgetMs"
  | "monotonic"
  | "now"
  | "retryCommand"
  | "recoveryCommand"
  | "preserveVolumes"
  | "recheckOwnership"
> & { admitBudgetMs: number; monotonic: () => number; env: NodeJS.ProcessEnv };

// Reuse the allocator's external binding for a live Git registration. Keep the
// checkout admission while taking the project lock, as resource allocation does.
export async function releaseRegistered(
  project: ReturnType<typeof loadRetireProject>,
  options: RegisteredRelease,
  entry: Registration,
  list: () => Promise<Registration[]>,
): Promise<ExecuteResourceReleaseWithHookResult> {
  const { target, admin, common, admission } = options;
  const { profile, projectId, commands, retire } = project.config;
  const hook = retire?.releaseHook;
  const fail = (
    reason: string,
    detail: string,
    mutated = false,
    next = commands.inspectResource,
  ): ExecuteResourceReleaseWithHookResult => ({
    ok: false,
    status: "error",
    reason,
    detail,
    next,
    retainOwnerRecord: true,
    mutated,
    receipts: [],
    remainingStepIds: [],
  });
  try {
    if (!hook || profile?.projectId !== projectId || !project.unchanged())
      return fail(
        "release-plan-invalid",
        "Verify the project profile and retry with a stable configuration.",
      );
    const dirCheck: DirectoryCheckOptions = {
      ...options.journalDirCheck,
      excluded: [...(options.journalDirCheck?.excluded ?? []), target, admin],
    };
    const lookup = {
      env: options.env,
      ...(options.journalDir === undefined ? {} : { journalRoot: options.journalDir }),
      repoCommon: common,
      canonicalTarget: target,
      canonicalAdmin: admin,
      dirCheck,
    };
    const setup = readSetupOwnerReceipt(lookup);
    if (setup.status !== "ok" || setup.receipt.projectId !== projectId)
      return fail("resource-ownership-unknown", "Verify the setup owner receipt.");
    const checkoutId = setup.receipt.ownerId;
    const registry = { env: options.env, projectId, checkoutId, dirCheck };
    const identity = {
      repoCommon: common,
      canonicalTarget: target,
      adminDir: admin,
      projectId,
      checkoutId,
    };
    const pool = await withResourcePoolLock(
      {
        poolId: projectId,
        provider: admission,
        commands,
        admitBudgetMs: options.admitBudgetMs,
        monotonic: options.monotonic,
      },
      async (poolHold) => {
        const owner = readResourceRecord(registry);
        if (
          owner.status !== "found" ||
          owner.record.status !== "active" ||
          !owner.record.targetPin ||
          !verifyTargetPinMatches(owner.record.targetPin, setup.receipt.targetPin) ||
          owner.record.configDigest !== computeProfileConfigDigest(profile) ||
          !isRecordOwnedByCheckout(owner.record, identity)
        )
          return fail(
            "resource-ownership-unknown",
            "Verify the active resource owner and profile.",
          );
        const close = join(dirname(setup.path), "close-" + checkoutId + ".json");
        const allocation = allocationAt(close, owner.record, hook.command);
        if (!allocation || allocation.head !== entry.head || allocation.branch !== entry.branch)
          return fail("release-plan-invalid", "Verify the allocation, branch and HEAD.");
        const recordDir = checkedRecordDir(target, allocation.recordDir);
        if (recordDir === undefined) return fail("unsafe-record-entry", recordDirHint);
        const resourceDir = dirname(owner.path);
        const resourcePin = pin(lstatSync(resourceDir, { bigint: true }));
        const live = async () => {
          try {
            if (!(await admission.verifyHeld(poolHold))) return false;
            const current = readSetupOwnerReceipt(lookup);
            const registered = readResourceRecord(registry);
            return (
              current.status === "ok" &&
              digest(current.receipt) === digest(setup.receipt) &&
              registered.status === "found" &&
              digest(registered.record) === digest(owner.record) &&
              pinned(target, admin, setup.receipt, true) &&
              digest(privateJson(close) ?? null) === digest(allocation) &&
              checkedRecordDir(target, allocation.recordDir) === recordDir &&
              project.unchanged()
            );
          } catch {
            return false;
          }
        };
        const result = await executeResourceReleaseWithHook({
          ...options,
          hook,
          commands,
          identity,
          ownerRecord: owner.record,
          plan: allocation.plan,
          expectedPlanSha256: allocation.planSha256,
          attemptId: digest(allocation),
          recordDir,
          volumeStepIds: allocation.volumeStepIds,
          recordInspectCommand: commands.inspectResource,
          hasLiveOwnership: live,
          runCommand: (ctx) =>
            defaultRunReleaseHookCommand({
              ...ctx,
              beforeSpawn: async () => {
                const matches = (await list()).filter((row) => row.raw === entry.raw);
                const current = matches[0];
                return (
                  matches.length === 1 &&
                  current !== undefined &&
                  current.valid &&
                  !current.locked &&
                  !current.prunable &&
                  current.head === allocation.head &&
                  current.branch === allocation.branch &&
                  (await live()) &&
                  (await ctx.beforeSpawn?.()) === true &&
                  project.unchanged()
                );
              },
            }),
        });
        if (!result.ok) return result;
        try {
          if (
            !(await live()) ||
            typeof admission.verifyHeldExclusive !== "function" ||
            !(await admission.verifyHeldExclusive(options.hold, [
              pathAdmissionKey(common, target),
              adminAdmissionKey(common, admin),
            ]))
          )
            return fail(
              "admission-lost",
              "Reconcile the release receipt and owner before retrying.",
              true,
            );
          const ownershipFailure = () => {
            const owned = options.recheckOwnership?.();
            if (owned === undefined || owned.state === "clear") return undefined;
            return {
              ...fail(
                owned.state + "-orchestration-owner",
                "Refresh orchestration ownership before changing the owner record.",
                result.mutated,
                owned.next,
              ),
              planSha256: result.planSha256,
              receiptPath: result.receiptPath,
              receipts: result.receipts,
            };
          };
          if (result.retainOwnerRecord) {
            const blocked = ownershipFailure();
            if (blocked !== undefined) return blocked;
            if (
              !writeResourceRecord({
                record: {
                  ...owner.record,
                  status: result.nextOwnerStatus,
                  updatedAt: new Date().toISOString(),
                },
                dirCheck,
                env: options.env,
              }).ok
            )
              throw Error();
          } else {
            const fd = openSync(resourceDir, directoryFlags);
            try {
              if (!sameDirectory(fd, resourceDir, resourcePin)) throw Error();
              const blocked = ownershipFailure();
              if (blocked !== undefined) return blocked;
              unlinkSync(anchored(fd, checkoutId + ".json"));
              syncDirectory(fd);
            } finally {
              closeSync(fd);
            }
          }
          return result;
        } catch {
          return fail("record-failed", "Reconcile the release receipt and resource owner.", true);
        }
      },
    );
    return pool.ok ? pool.value : fail(pool.reason, pool.diagnostic);
  } catch {
    return fail(
      "resource-ownership-unknown",
      "Verify the release receipt and resource owner before retrying.",
    );
  }
}
