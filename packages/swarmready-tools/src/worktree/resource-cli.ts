import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { ToolError } from "../shared/output.ts";
import { AdmissionUnavailableError } from "./admission.ts";
import type { GitInspection } from "./git.ts";
import { closeOnExec, defaultLockDir, isTmpPath, type DirectoryCheckOptions } from "./lock-dir.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  defaultRunProfileCommand,
  ensureProfile,
  inspectProfile,
  type EnsureProfileAction,
  type EnsureProfileResult,
  type InspectProfileStatus,
  type ProcFsOptions,
  type ProfileCommandRunner,
} from "./resource-profile.ts";
import {
  computeCheckoutId,
  type CheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import type {
  ExplicitSlotConflictKind,
  PortAvailabilityProbe,
  PreferredSlotFn,
  ResourcePoolLockProvider,
} from "./resource-slots.ts";
import { loadSetupConfig, sanitizeDiagnostic } from "./setup-config.ts";
import { canonicalizePath, preflightSetup } from "./setup-preflight.ts";
import { closeInherited } from "./supervise-process.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const controlChars = /[\p{Cc}]/u;
const nonNegIntPattern = /^(?:0|[1-9]\d*)$/u;

export interface ParsedResourceArgs {
  readonly configPath: string;
  readonly target: string;
  readonly source?: string;
  readonly check: boolean;
  readonly apply: boolean;
  readonly slot?: number;
  readonly allowTmpTarget: boolean;
}

export interface RunWorktreeResourceOptions extends ProcFsOptions {
  readonly configPath: string;
  readonly target: string;
  readonly source?: string;
  readonly cwd?: string;
  readonly check?: boolean;
  readonly apply?: boolean;
  readonly explicitSlot?: number;
  readonly allowTmpTarget?: boolean;
  readonly stateRoot?: string;
  readonly lockDir?: string;
  readonly provider?: ResourcePoolLockProvider;
  readonly admitBudgetMs?: number;
  readonly allocatedBy?: string;
  readonly hasLiveResource?: (record: ResourceOwnerRecord) => boolean | Promise<boolean>;
  readonly isPortAvailable?: PortAvailabilityProbe;
  readonly preferredSlotFn?: PreferredSlotFn;
  readonly runCommand?: ProfileCommandRunner;
  readonly now?: () => Date;
  readonly monotonic?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly expectedUid?: number;
  readonly git?: GitInspection;
  readonly dirCheck?: DirectoryCheckOptions;
  readonly allowTmpfsForTest?: boolean;
  readonly readFdinfo?: (fd: number) => string;
}

export interface ResourceResult {
  readonly ok: boolean;
  readonly mode: "ensure" | "check";
  readonly status?: InspectProfileStatus;
  readonly action?: EnsureProfileAction;
  readonly reason?: string;
  readonly configError?: boolean;
  readonly projectId?: string;
  readonly checkoutId?: string;
  readonly canonicalPrimary?: string;
  readonly canonicalTarget?: string;
  readonly slot?: number;
  readonly ports?: Readonly<Record<string, number>>;
  readonly configDigest?: string;
  readonly foreignCacheIgnored?: boolean;
  readonly live?: boolean;
  readonly conflictKind?: ExplicitSlotConflictKind;
  readonly detail?: string;
  readonly next?: string;
}

function resourceUsage(message: string): never {
  throw new ToolError("WORKTREE_USAGE", message, "Run swarmready help worktree.");
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

function isValidAbsPath(p: string): boolean {
  return p !== "" && isAbsolute(p) && !p.includes("\0") && !controlChars.test(p);
}

export function parseResourceArgs(
  args: readonly string[],
  cwd = process.cwd(),
): ParsedResourceArgs {
  let configPath: string | undefined;
  let target: string | undefined;
  let source: string | undefined;
  let slot: number | undefined;
  let check = false;
  let apply = false;
  let allowTmpTarget = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--check") {
      if (check) resourceUsage("Duplicate --check flag.");
      check = true;
      continue;
    }
    if (token === "--apply") {
      if (apply) resourceUsage("Duplicate --apply flag.");
      apply = true;
      continue;
    }
    if (token === "--allow-tmp-target") {
      if (allowTmpTarget) resourceUsage("Duplicate --allow-tmp-target flag.");
      allowTmpTarget = true;
      continue;
    }
    if (token === "--slot") {
      if (slot !== undefined) resourceUsage("Duplicate --slot flag.");
      const value = args[++i];
      if (
        value === undefined ||
        value === "" ||
        value.includes("\0") ||
        controlChars.test(value) ||
        !nonNegIntPattern.test(value)
      ) {
        resourceUsage("Invalid value for --slot. Expected a non-negative integer.");
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        resourceUsage("Invalid value for --slot. Expected a non-negative integer.");
      }
      slot = parsed;
      continue;
    }
    if (token === "--config" || token === "--target" || token === "--source") {
      const value = args[++i];
      if (
        value === undefined ||
        value === "" ||
        value.startsWith("--") ||
        value.includes("\0") ||
        controlChars.test(value) ||
        hasUserinfo(value)
      ) {
        resourceUsage("Invalid value for " + token + ".");
      }
      const resolved = resolve(cwd, value);
      if (token === "--config") {
        if (configPath !== undefined) resourceUsage("Duplicate --config flag.");
        configPath = resolved;
      } else if (token === "--target") {
        if (target !== undefined) resourceUsage("Duplicate --target flag.");
        target = resolved;
      } else {
        if (source !== undefined) resourceUsage("Duplicate --source flag.");
        source = resolved;
      }
      continue;
    }
    resourceUsage("Invalid worktree resource flag or argument.");
  }

  if (configPath === undefined) {
    resourceUsage("Missing required --config FILE.");
  }
  if (check && slot !== undefined) {
    resourceUsage("--check cannot be combined with --slot.");
  }
  if (check && apply) {
    resourceUsage("--check cannot be combined with --apply.");
  }

  return {
    configPath,
    target: target ?? resolve(cwd),
    ...(source !== undefined ? { source } : {}),
    check,
    apply,
    ...(slot !== undefined ? { slot } : {}),
    allowTmpTarget,
  };
}

function readSmallRegularFile(filePath: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
    );
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(filePath, { bigint: true });
    if (
      !opened.isFile() ||
      !listed.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.size > BigInt(maxBytes)
    ) {
      return undefined;
    }
    const buf = Buffer.alloc(Number(opened.size) + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > maxBytes) return undefined;
    }
    return buf.subarray(0, len);
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors during cleanup.
    }
  }
}

function verifyRealDirectory(
  dir: string,
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
):
  | { readonly ok: true; readonly canonical: string; readonly stat: BigIntStats }
  | { readonly ok: false; readonly detail: string } {
  let fd: number;
  try {
    const flags =
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
    fd = openSync(dir, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, detail: "cannot open directory (" + code + ")" };
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const listed = lstatSync(dir, { bigint: true });
    if (
      !opened.isDirectory() ||
      !listed.isDirectory() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino
    ) {
      return { ok: false, detail: "directory changed during verification" };
    }
    let canonical = dir;
    if (platform === "linux" || readFdPath !== undefined) {
      try {
        canonical = (readFdPath ?? ((id) => readlinkSync("/proc/self/fd/" + String(id))))(fd);
      } catch {
        return { ok: false, detail: "cannot resolve canonical directory path" };
      }
      if (!isAbsolute(canonical) || canonical.endsWith(" (deleted)")) {
        return { ok: false, detail: "directory is deleted or unresolvable" };
      }
    }
    return { ok: true, canonical: normalizeDirPath(canonical), stat: opened };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, detail: "cannot inspect directory (" + code + ")" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors during cleanup.
    }
  }
}

function resolveLinkedWorktreeGitDirs(
  canonicalTarget: string,
  canonicalPrimary: string,
  readFdPath?: (fd: number) => string,
  platform: NodeJS.Platform = process.platform,
):
  | { readonly ok: true; readonly repoCommon: string; readonly adminDir: string }
  | { readonly ok: false; readonly detail: string } {
  const dotGitPath = join(canonicalTarget, ".git");
  let dotGitStat: BigIntStats;
  try {
    dotGitStat = lstatSync(dotGitPath, { bigint: true });
  } catch {
    return {
      ok: false,
      detail: "Target worktree " + canonicalTarget + " does not contain a .git file.",
    };
  }
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) {
    return {
      ok: false,
      detail:
        "Target worktree " +
        canonicalTarget +
        " .git entry must be a regular linked-worktree pointer file.",
    };
  }
  const rawDotGit = readSmallRegularFile(dotGitPath, 4096);
  if (rawDotGit === undefined) {
    return {
      ok: false,
      detail: "Cannot read linked-worktree .git file at " + canonicalTarget + ".",
    };
  }
  let dotGitText: string;
  try {
    dotGitText = utf8.decode(rawDotGit);
  } catch {
    return { ok: false, detail: "Linked-worktree .git file contains invalid UTF-8." };
  }
  const match = /^gitdir: (.+)\r?\n?$/u.exec(dotGitText);
  if (match === null) {
    return { ok: false, detail: "Linked-worktree .git file has an invalid gitdir pointer." };
  }
  const rawAdmin = match[1] as string;
  const resolvedAdmin = isAbsolute(rawAdmin) ? rawAdmin : canonicalTarget + "/" + rawAdmin;
  if (!isValidAbsPath(resolvedAdmin)) {
    return { ok: false, detail: "Linked-worktree admin gitdir path is invalid." };
  }
  const adminCanon = canonicalizePath(resolvedAdmin);
  if (!adminCanon.ok) {
    return {
      ok: false,
      detail: "Cannot resolve linked-worktree admin dir (" + adminCanon.detail + ").",
    };
  }
  const adminCheck = verifyRealDirectory(adminCanon.canonical, readFdPath, platform);
  if (!adminCheck.ok) {
    return {
      ok: false,
      detail: "Linked-worktree admin dir is invalid (" + adminCheck.detail + ").",
    };
  }
  const adminDir = adminCheck.canonical;

  const commonFile = join(adminDir, "commondir");
  let commonFileStat: BigIntStats;
  try {
    commonFileStat = lstatSync(commonFile, { bigint: true });
  } catch {
    return {
      ok: false,
      detail: "Linked-worktree admin dir is missing commondir (possible primary or detached repo).",
    };
  }
  if (commonFileStat.isSymbolicLink() || !commonFileStat.isFile()) {
    return { ok: false, detail: "Linked-worktree commondir entry must be a regular file." };
  }
  const rawCommon = readSmallRegularFile(commonFile, 4096);
  if (rawCommon === undefined) {
    return { ok: false, detail: "Cannot read linked-worktree commondir file." };
  }
  let commonText: string;
  try {
    commonText = utf8.decode(rawCommon).replace(/\r?\n$/u, "");
  } catch {
    return { ok: false, detail: "Linked-worktree commondir contains invalid UTF-8." };
  }
  if (commonText === "" || commonText.includes("\0") || controlChars.test(commonText)) {
    return { ok: false, detail: "Linked-worktree commondir path is invalid." };
  }
  const resolvedCommon = isAbsolute(commonText) ? commonText : adminDir + "/" + commonText;
  if (!isValidAbsPath(resolvedCommon)) {
    return { ok: false, detail: "Linked-worktree common gitdir path is invalid." };
  }
  const commonCanon = canonicalizePath(resolvedCommon);
  if (!commonCanon.ok) {
    return { ok: false, detail: "Cannot resolve Git common dir (" + commonCanon.detail + ")." };
  }
  const commonCheck = verifyRealDirectory(commonCanon.canonical, readFdPath, platform);
  if (!commonCheck.ok) {
    return { ok: false, detail: "Git common dir is invalid (" + commonCheck.detail + ")." };
  }
  const repoCommon = commonCheck.canonical;

  if (adminDir === repoCommon) {
    return { ok: false, detail: "Target worktree admin dir equals Git common dir." };
  }
  const adminParent = dirname(adminDir);
  if (basename(adminParent) !== "worktrees" || dirname(adminParent) !== repoCommon) {
    return {
      ok: false,
      detail: "Target worktree admin dir is not under <common-dir>/worktrees/.",
    };
  }

  const backRaw = readSmallRegularFile(join(adminDir, "gitdir"), 4096);
  if (backRaw === undefined) {
    return { ok: false, detail: "Linked-worktree admin dir is missing back-pointer gitdir file." };
  }
  let backText: string;
  try {
    backText = utf8.decode(backRaw).replace(/\r?\n$/u, "");
  } catch {
    return {
      ok: false,
      detail: "Linked-worktree admin gitdir back-pointer contains invalid UTF-8.",
    };
  }
  if (backText === "" || backText.includes("\0") || controlChars.test(backText)) {
    return { ok: false, detail: "Linked-worktree admin gitdir back-pointer is invalid." };
  }
  const backResolved = isAbsolute(backText) ? backText : adminDir + "/" + backText;
  const backCanon = canonicalizePath(backResolved);
  if (!backCanon.ok || backCanon.canonical !== dotGitPath) {
    return {
      ok: false,
      detail: "Linked-worktree admin gitdir back-pointer does not match target .git file.",
    };
  }

  // Primary checkout must own repoCommon as a real .git directory (rejects bare
  // repositories, detached --separate-git-dir, and cross-repo --source overrides).
  const primaryDotGit = join(canonicalPrimary, ".git");
  const primaryGitCheck = verifyRealDirectory(primaryDotGit, readFdPath, platform);
  if (!primaryGitCheck.ok) {
    return {
      ok: false,
      detail:
        "Primary checkout " +
        canonicalPrimary +
        " does not have a real .git directory (bare or --separate-git-dir repository).",
    };
  }
  if (
    primaryGitCheck.stat.dev !== commonCheck.stat.dev ||
    primaryGitCheck.stat.ino !== commonCheck.stat.ino
  ) {
    return {
      ok: false,
      detail: "Primary checkout .git directory does not match target worktree Git common dir.",
    };
  }

  return { ok: true, repoCommon, adminDir };
}

function mapProfileFailureReason(reason: string): string {
  switch (reason) {
    case "primary-checkout":
      return "target-is-primary";
    case "cache-symlink-escape":
    case "cache-write-failed":
      return "cache-path-invalid";
    case "registry-write-failed":
      return "registry-invalid";
    default:
      return reason;
  }
}

export async function runWorktreeResource(
  options: RunWorktreeResourceOptions,
): Promise<ResourceResult> {
  if (process.argv[0] === "scriptc") closeInherited();
  const mode: "ensure" | "check" = options.check === true ? "check" : "ensure";

  if (options.check === true && options.explicitSlot !== undefined) {
    resourceUsage("--check cannot be combined with --slot.");
  }
  if (options.check === true && options.apply === true) {
    resourceUsage("--check cannot be combined with --apply.");
  }
  if (
    options.explicitSlot !== undefined &&
    (Object.is(options.explicitSlot, -0) ||
      !Number.isSafeInteger(options.explicitSlot) ||
      options.explicitSlot < 0)
  ) {
    resourceUsage("Invalid value for --slot. Expected a non-negative integer.");
  }

  const loaded = loadSetupConfig(
    options.configPath,
    options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {},
  );
  if (!loaded.ok) {
    return {
      ok: false,
      mode,
      reason: loaded.reason,
      configError: true,
      detail: sanitizeDiagnostic(loaded.detail),
      next: sanitizeDiagnostic(loaded.next),
    };
  }
  const config = loaded.config;
  if (config.profile === undefined) {
    return {
      ok: false,
      mode,
      reason: "profile-not-configured",
      configError: true,
      projectId: config.projectId,
      detail: sanitizeDiagnostic("No resource profile configured for " + config.projectId + "."),
      next: sanitizeDiagnostic(config.commands.inspectResource),
    };
  }

  const baseEnv = options.env ?? process.env;
  const allowTmp = options.allowTmpTarget === true;
  const inspectNext = sanitizeDiagnostic(config.commands.inspectResource);

  if (!isValidAbsPath(options.target)) {
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      detail: sanitizeDiagnostic(
        "Target worktree path must be an absolute path without control characters.",
      ),
      next: inspectNext,
    };
  }
  if (!allowTmp && isTmpPath(options.target)) {
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      detail: sanitizeDiagnostic(
        "Target worktree path " + options.target + " must not be under /tmp.",
      ),
      next: inspectNext,
    };
  }

  // Reject symlinked or non-directory targets directly before canonicalization.
  let targetStat: BigIntStats;
  try {
    targetStat = lstatSync(options.target, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      detail: sanitizeDiagnostic(
        "Target worktree path " + options.target + " cannot be inspected (" + code + ").",
      ),
      next: inspectNext,
    };
  }
  if (targetStat.isSymbolicLink()) {
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      detail: sanitizeDiagnostic(
        "Target worktree path " + options.target + " must be a real directory (not a symlink).",
      ),
      next: inspectNext,
    };
  }
  if (!targetStat.isDirectory()) {
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      detail: sanitizeDiagnostic("Target worktree path " + options.target + " is not a directory."),
      next: inspectNext,
    };
  }

  // Reuse setup preflight with steps: [] for target/mount/source/primary/bare/separate-git-dir checks.
  const preflight = await preflightSetup({
    config: { ...config, steps: [] },
    target: options.target,
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.git !== undefined ? { git: options.git } : {}),
    ...(options.allowTmpTarget !== undefined ? { allowTmpTarget: options.allowTmpTarget } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.readMountinfo !== undefined ? { readMountinfo: options.readMountinfo } : {}),
    ...(options.readFdinfo !== undefined ? { readFdinfo: options.readFdinfo } : {}),
    ...(options.readFdPath !== undefined ? { readFdPath: options.readFdPath } : {}),
    repairCommand: config.commands.inspectResource,
  });
  if (!preflight.ok) {
    const reason =
      preflight.reason === "setup-target-is-primary" ? "target-is-primary" : "invalid-identity";
    return {
      ok: false,
      mode,
      reason,
      projectId: config.projectId,
      detail: sanitizeDiagnostic(preflight.detail),
      next: inspectNext,
    };
  }

  const { canonicalPrimary, canonicalTarget } = preflight;
  const platform = options.platform ?? process.platform;
  const gitDirs = resolveLinkedWorktreeGitDirs(
    canonicalTarget,
    canonicalPrimary,
    options.readFdPath,
    platform,
  );
  if (!gitDirs.ok) {
    return {
      ok: false,
      mode,
      reason: "invalid-identity",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      detail: sanitizeDiagnostic(gitDirs.detail),
      next: inspectNext,
    };
  }

  const checkoutId = computeCheckoutId(canonicalTarget, gitDirs.repoCommon);
  const identity: CheckoutIdentity = {
    projectId: config.projectId,
    checkoutId,
    repoCommon: gitDirs.repoCommon,
    canonicalTarget,
    adminDir: gitDirs.adminDir,
  };

  const mergedDirCheck: DirectoryCheckOptions | undefined =
    options.dirCheck !== undefined || options.readFdinfo !== undefined
      ? {
          ...(options.dirCheck?.label !== undefined ? { label: options.dirCheck.label } : {}),
          ...(options.dirCheck?.excluded !== undefined
            ? { excluded: options.dirCheck.excluded }
            : {}),
          ...(options.dirCheck?.euid !== undefined ? { euid: options.dirCheck.euid } : {}),
          ...(options.dirCheck?.readMountinfo !== undefined
            ? { readMountinfo: options.dirCheck.readMountinfo }
            : {}),
          ...(options.dirCheck?.readFdinfo !== undefined
            ? { readFdinfo: options.dirCheck.readFdinfo }
            : options.readFdinfo !== undefined
              ? { readFdinfo: options.readFdinfo }
              : {}),
          ...(options.dirCheck?.readFdPath !== undefined
            ? { readFdPath: options.dirCheck.readFdPath }
            : {}),
        }
      : undefined;

  const sharedProfileOpts = {
    config,
    identity,
    canonicalPrimary,
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    env: baseEnv,
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
    ...(mergedDirCheck !== undefined ? { dirCheck: mergedDirCheck } : {}),
    ...(options.allowTmpfsForTest !== undefined
      ? { allowTmpfsForTest: options.allowTmpfsForTest }
      : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.readFdPath !== undefined ? { readFdPath: options.readFdPath } : {}),
    ...(options.readMountinfo !== undefined ? { readMountinfo: options.readMountinfo } : {}),
  };

  if (mode === "check") {
    const inspected = inspectProfile(sharedProfileOpts);
    if (!inspected.ok) {
      return {
        ok: false,
        mode: "check",
        reason: mapProfileFailureReason(inspected.reason),
        projectId: config.projectId,
        checkoutId,
        canonicalPrimary,
        canonicalTarget,
        detail: sanitizeDiagnostic(inspected.diagnostic),
        next: sanitizeDiagnostic(inspected.inspectCommand),
      };
    }

    if ("record" in inspected && inspected.record.status === "orphan") {
      return {
        ok: false,
        mode: "check",
        status: inspected.status,
        reason: "resource-orphan",
        projectId: config.projectId,
        checkoutId,
        canonicalPrimary,
        canonicalTarget,
        slot: inspected.record.slot,
        ports: inspected.record.ports,
        configDigest: inspected.configDigest,
        detail: sanitizeDiagnostic(
          "Resource slot " +
            String(inspected.record.slot) +
            " for checkout " +
            canonicalTarget +
            " is marked orphan.",
        ),
        next: inspectNext,
      };
    }

    switch (inspected.status) {
      case "allocated": {
        return {
          ok: true,
          mode: "check",
          status: "allocated",
          projectId: config.projectId,
          checkoutId,
          canonicalPrimary,
          canonicalTarget,
          slot: inspected.record.slot,
          ports: inspected.record.ports,
          configDigest: inspected.configDigest,
        };
      }
      case "unallocated":
        return {
          ok: false,
          mode: "check",
          status: "unallocated",
          reason: "profile-incomplete",
          projectId: config.projectId,
          checkoutId,
          canonicalPrimary,
          canonicalTarget,
          configDigest: inspected.configDigest,
          detail: sanitizeDiagnostic(
            "No resource slot allocated for checkout " + canonicalTarget + ".",
          ),
          next: sanitizeDiagnostic(config.commands.allocateRetry),
        };
      case "cache-missing":
        return {
          ok: false,
          mode: "check",
          status: "cache-missing",
          reason: "profile-incomplete",
          projectId: config.projectId,
          checkoutId,
          canonicalPrimary,
          canonicalTarget,
          slot: inspected.record.slot,
          ports: inspected.record.ports,
          configDigest: inspected.configDigest,
          detail: sanitizeDiagnostic(
            "Local resource cache is missing or stale for slot " +
              String(inspected.record.slot) +
              ".",
          ),
          next: sanitizeDiagnostic(config.commands.allocateRetry),
        };
      case "foreign-cache":
        return {
          ok: false,
          mode: "check",
          status: "foreign-cache",
          reason: "profile-incomplete",
          projectId: config.projectId,
          checkoutId,
          canonicalPrimary,
          canonicalTarget,
          ...(inspected.record !== undefined
            ? { slot: inspected.record.slot, ports: inspected.record.ports }
            : {}),
          configDigest: inspected.configDigest,
          detail: sanitizeDiagnostic(
            "Local resource cache belongs to another checkout and is ignored.",
          ),
          next: sanitizeDiagnostic(config.commands.allocateRetry),
        };
      case "config-changed":
        return {
          ok: false,
          mode: "check",
          status: "config-changed",
          reason: "profile-change-deferred",
          projectId: config.projectId,
          checkoutId,
          canonicalPrimary,
          canonicalTarget,
          slot: inspected.record.slot,
          ports: inspected.record.ports,
          configDigest: inspected.configDigest,
          foreignCacheIgnored: inspected.foreignCacheIgnored,
          detail: sanitizeDiagnostic(
            "Resource profile configuration changed for slot " +
              String(inspected.record.slot) +
              ".",
          ),
          next: sanitizeDiagnostic(config.commands.applyProfileAfterStop),
        };
    }
  }

  const lockDir = options.lockDir ?? defaultLockDir(baseEnv);
  let ensured: EnsureProfileResult;
  try {
    ensured = await ensureProfile({
      ...sharedProfileOpts,
      ...(lockDir !== undefined ? { lockDir } : {}),
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.admitBudgetMs !== undefined ? { admitBudgetMs: options.admitBudgetMs } : {}),
      ...(options.explicitSlot !== undefined ? { explicitSlot: options.explicitSlot } : {}),
      ...(options.apply !== undefined ? { apply: options.apply } : {}),
      ...(options.allocatedBy !== undefined ? { allocatedBy: options.allocatedBy } : {}),
      ...(options.hasLiveResource !== undefined
        ? { hasLiveResource: options.hasLiveResource }
        : {}),
      ...(options.isPortAvailable !== undefined
        ? { isPortAvailable: options.isPortAvailable }
        : {}),
      ...(options.preferredSlotFn !== undefined
        ? { preferredSlotFn: options.preferredSlotFn }
        : {}),
      // Raw platform binaries keep the same Node launcher requirement as the
      // public resource command in the package wrapper.
      runCommand: options.runCommand ?? ((ctx) => defaultRunProfileCommand(ctx, false)),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.monotonic !== undefined ? { monotonic: options.monotonic } : {}),
    });
  } catch (error) {
    if (error instanceof AdmissionUnavailableError) {
      return {
        ok: false,
        mode: "ensure",
        reason: "registry-invalid",
        projectId: config.projectId,
        checkoutId,
        canonicalPrimary,
        canonicalTarget,
        detail: sanitizeDiagnostic(error.message),
        next: inspectNext,
      };
    }
    throw error;
  }

  if (ensured.ok) {
    return {
      ok: true,
      mode: "ensure",
      status: "allocated",
      action: ensured.action,
      projectId: config.projectId,
      checkoutId,
      canonicalPrimary,
      canonicalTarget,
      slot: ensured.record.slot,
      ports: ensured.record.ports,
      configDigest: ensured.record.configDigest,
      foreignCacheIgnored: ensured.foreignCacheIgnored,
    };
  }

  if (ensured.reason === "profile-change-deferred") {
    return {
      ok: false,
      mode: "ensure",
      status: "config-changed",
      reason: "profile-change-deferred",
      projectId: config.projectId,
      checkoutId,
      canonicalPrimary,
      canonicalTarget,
      slot: ensured.record.slot,
      ports: ensured.record.ports,
      live: ensured.live,
      detail: sanitizeDiagnostic(ensured.diagnostic),
      next: sanitizeDiagnostic(ensured.applyCommand),
    };
  }

  if (ensured.reason === "resource-orphan") {
    return {
      ok: false,
      mode: "ensure",
      reason: "resource-orphan",
      projectId: config.projectId,
      checkoutId,
      canonicalPrimary,
      canonicalTarget,
      slot: ensured.record.slot,
      ports: ensured.record.ports,
      detail: sanitizeDiagnostic(ensured.diagnostic),
      next: sanitizeDiagnostic(ensured.inspectCommand),
    };
  }

  if (ensured.reason === "slot-unavailable") {
    return {
      ok: false,
      mode: "ensure",
      reason: "slot-unavailable",
      conflictKind: ensured.conflictKind,
      projectId: config.projectId,
      checkoutId,
      canonicalPrimary,
      canonicalTarget,
      detail: sanitizeDiagnostic(ensured.diagnostic),
      next: sanitizeDiagnostic(ensured.inspectCommand),
    };
  }

  if ("retryCommand" in ensured) {
    return {
      ok: false,
      mode: "ensure",
      reason: mapProfileFailureReason(ensured.reason),
      projectId: config.projectId,
      checkoutId,
      canonicalPrimary,
      canonicalTarget,
      detail: sanitizeDiagnostic(ensured.diagnostic),
      next: sanitizeDiagnostic(ensured.retryCommand),
    };
  }

  return {
    ok: false,
    mode: "ensure",
    reason: mapProfileFailureReason(ensured.reason),
    projectId: config.projectId,
    checkoutId,
    canonicalPrimary,
    canonicalTarget,
    detail: sanitizeDiagnostic(ensured.diagnostic),
    next: sanitizeDiagnostic(ensured.inspectCommand),
  };
}
