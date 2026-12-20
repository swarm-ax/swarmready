import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { ToolError } from "../shared/output.ts";
import { resolveProgram } from "./git-program.ts";
import {
  discoverGit,
  superviseSetupCommand,
  type GitInspection,
  type SetupCommandResult,
} from "./git.ts";
import {
  closeOnExec,
  defaultJournalDir,
  isTmpPath,
  type DirectoryCheckOptions,
} from "./lock-dir.ts";
import {
  captureTargetPin,
  createSetupOwnerReceipt,
  writeSetupOwnerReceipt,
  type InodePin,
} from "./owner-receipt.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  loadSetupConfig,
  matchesExclude,
  sanitizeDiagnostic,
  validateSafeRelativePath,
  type CommandStep,
  type CopyStep,
  type MergeStep,
  type ProjectWorktreeConfig,
  type RetryPolicy,
  type SetupStep,
} from "./setup-config.ts";
import {
  checkSetupFingerprint,
  fingerprintDefaultMaxToolchainBytes,
  writeStableSetupFingerprint,
  type ToolchainRunner,
} from "./setup-fingerprint.ts";
import {
  copyFileAnchored,
  inspectMergeSymlinkTarget,
  isExcludedMergePath,
  maxSymlinkHops,
  mergeDirectoryAnchored,
  validateMergeSymlinkForTarget,
  type MergeSrcAlias,
} from "./setup-fs.ts";
import { canonicalizePath, preflightSetup, type VerifiedSource } from "./setup-preflight.ts";
import { closeInherited } from "./supervise-process.ts";

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const maxGitPointerBytes = 8192;
const controlChars = /[\p{Cc}]/u;
const maxCanonicalPathBytes = 4096;
const defaultToolchainTimeoutMs = 10000;
const strippedGitEnvKeys = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "SWARMREADY_WITNESS_LOCK",
]);

export type SetupStepStatus =
  | "completed"
  | "preserved"
  | "skipped"
  | "fresh"
  | "missing"
  | "stale"
  | "failed"
  | "pending";

export interface SetupStepOutcome {
  readonly id: string;
  readonly kind: "command" | "copy" | "merge";
  readonly status: SetupStepStatus;
  readonly retried?: boolean;
  readonly path?: string;
  readonly detail?: string;
}

export interface SetupResult {
  readonly ok: boolean;
  readonly mode: "setup" | "check" | "primary";
  readonly reason?: string;
  readonly configError?: boolean;
  readonly projectId?: string;
  readonly canonicalPrimary?: string;
  readonly canonicalTarget?: string;
  readonly sourceMode?: "explicit" | "common-dir";
  readonly completed: readonly SetupStepOutcome[];
  readonly failed?: SetupStepOutcome;
  readonly pending: readonly string[];
  readonly detail?: string;
  readonly next?: string;
}

export interface ParsedSetupArgs {
  readonly configPath: string;
  readonly target: string;
  readonly source?: string;
  readonly check: boolean;
  readonly allowTmpTarget: boolean;
}

export type SetupCommandRunner = (
  command: readonly [string, ...string[]],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<SetupCommandResult>;

export interface RunWorktreeSetupOptions {
  readonly configPath: string;
  readonly target: string;
  readonly source?: string;
  readonly cwd?: string;
  readonly check?: boolean;
  readonly allowTmpTarget?: boolean;
  readonly allowTmpfsForTest?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly stateHome?: string;
  readonly journalRoot?: string;
  readonly expectedUid?: number;
  readonly git?: GitInspection;
  readonly platform?: NodeJS.Platform;
  readonly readMountinfo?: () => string;
  readonly readFdinfo?: (fd: number) => string;
  readonly readFdPath?: (fd: number) => string;
  readonly runCommand?: SetupCommandRunner;
  readonly runToolchain?: ToolchainRunner;
}

function setupUsage(message: string): never {
  throw new ToolError("WORKTREE_USAGE", message, "Run swarmready help worktree.");
}

export function parseSetupArgs(args: readonly string[], cwd = process.cwd()): ParsedSetupArgs {
  let configPath: string | undefined;
  let target: string | undefined;
  let source: string | undefined;
  let check = false;
  let allowTmpTarget = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--check") {
      check = true;
      continue;
    }
    if (token === "--allow-tmp-target") {
      allowTmpTarget = true;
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
        setupUsage("Invalid value for " + token + ".");
      }
      const resolved = resolve(cwd, value);
      if (token === "--config") {
        if (configPath !== undefined) setupUsage("Duplicate --config flag.");
        configPath = resolved;
      } else if (token === "--target") {
        if (target !== undefined) setupUsage("Duplicate --target flag.");
        target = resolved;
      } else {
        if (source !== undefined) setupUsage("Duplicate --source flag.");
        source = resolved;
      }
      continue;
    }
    setupUsage("Invalid worktree setup flag or argument.");
  }

  if (configPath === undefined) {
    setupUsage("Missing required --config FILE.");
  }

  return {
    configPath,
    target: target ?? resolve(cwd),
    ...(source !== undefined ? { source } : {}),
    check,
    allowTmpTarget,
  };
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

function insideRoot(candidate: string, root: string): boolean {
  const normRoot = normalizeDirPath(root);
  return normRoot === "/"
    ? candidate.startsWith("/") && candidate !== "/"
    : candidate.startsWith(normRoot + "/");
}

function pushSegmentsReversed(stack: string[], pathText: string): void {
  const parts = pathText.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i] as string;
    if (seg !== "" && seg !== ".") stack.push(seg);
  }
}

// Resolve relPath strictly inside canonicalTarget (or equal to it when
// allowEqual is true) using lstatSync/readlinkSync only. Rejects symlink
// escapes, dangling links, and cycles.
function resolveInsideTarget(
  canonicalTarget: string,
  relPath: string,
  expected: "dir" | "any",
  allowEqual: boolean,
):
  | { readonly ok: true; readonly canonical: string }
  | {
      readonly ok: false;
      readonly reason: "escape" | "missing" | "invalid";
      readonly detail: string;
    } {
  if (!validateSafeRelativePath(relPath, allowEqual)) {
    return { ok: false, reason: "invalid", detail: "invalid relative path inside target" };
  }
  const normRoot = normalizeDirPath(canonicalTarget);
  if (relPath === ".") {
    if (!allowEqual) {
      return { ok: false, reason: "invalid", detail: "path must be strictly inside target" };
    }
    try {
      const st = lstatSync(normRoot, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "escape", detail: "target checkout root is not a directory" };
      }
    } catch {
      return { ok: false, reason: "missing", detail: "target checkout root is inaccessible" };
    }
    return { ok: true, canonical: normRoot };
  }
  let cur = normRoot;
  const stack: string[] = [];
  pushSegmentsReversed(stack, relPath);
  let hops = 0;
  while (stack.length > 0) {
    const seg = stack.pop() as string;
    if (seg === "..") {
      const parent = dirname(cur);
      if (parent !== normRoot && !insideRoot(parent, normRoot)) {
        return { ok: false, reason: "escape", detail: "path escapes target checkout via .." };
      }
      cur = parent;
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    if (Buffer.byteLength(next, "utf8") > maxCanonicalPathBytes) {
      return { ok: false, reason: "invalid", detail: "path exceeds maximum length" };
    }
    if (next !== normRoot && !insideRoot(next, normRoot) && !insideRoot(normRoot, next)) {
      return { ok: false, reason: "escape", detail: "path resolves outside target checkout" };
    }
    let st: BigIntStats;
    try {
      st = lstatSync(next, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      if (code === "ENOENT") return { ok: false, reason: "missing", detail: "path does not exist" };
      return { ok: false, reason: "invalid", detail: "cannot inspect path (" + code + ")" };
    }
    if (st.isSymbolicLink()) {
      hops++;
      if (hops > maxSymlinkHops) {
        return { ok: false, reason: "escape", detail: "symlink hop limit exceeded" };
      }
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        return { ok: false, reason: "escape", detail: "cannot read symlink target" };
      }
      if (target === "" || target.includes("\0")) {
        return { ok: false, reason: "escape", detail: "invalid symlink target" };
      }
      if (isAbsolute(target)) {
        cur = "/";
        if (target !== "/") pushSegmentsReversed(stack, target.slice(1));
      } else {
        pushSegmentsReversed(stack, target);
      }
      continue;
    }
    if (stack.length > 0 && !st.isDirectory()) {
      return { ok: false, reason: "invalid", detail: "parent segment is not a directory" };
    }
    if (stack.length === 0 && expected === "dir" && !st.isDirectory()) {
      return { ok: false, reason: "invalid", detail: "path is not a directory" };
    }
    cur = next;
  }
  if (allowEqual ? cur !== normRoot && !insideRoot(cur, normRoot) : !insideRoot(cur, normRoot)) {
    return { ok: false, reason: "escape", detail: "resolved path is outside target checkout" };
  }
  return { ok: true, canonical: cur };
}

function buildChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || strippedGitEnvKeys.has(key)) continue;
    out[key] = value;
  }
  return out;
}

interface InternalCommandResult {
  readonly result: SetupCommandResult;
  readonly failureReason: "setup-symlink-escape" | "setup-install-failed" | undefined;
}

type InternalCommandRunner = (
  command: readonly [string, ...string[]],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<InternalCommandResult>;

async function resolveExecutable(
  bin: string,
  cwd: string,
  canonicalTarget: string,
  env: NodeJS.ProcessEnv,
): Promise<
  | { readonly ok: true; readonly program: NonNullable<Awaited<ReturnType<typeof resolveProgram>>> }
  | {
      readonly ok: false;
      readonly reason: "setup-symlink-escape" | "setup-install-failed";
      readonly detail: string;
    }
> {
  let candidate = bin;
  if (bin.includes("/") && !isAbsolute(bin)) {
    // Allow a single leading "./" for repo-local executables without collapsing
    // any internal ".." or symlink segments.
    const normalizedBin = bin.startsWith("./") ? bin.slice(2) : bin;
    const baseRel =
      cwd === canonicalTarget
        ? normalizedBin
        : cwd.slice(canonicalTarget.length + 1) + "/" + normalizedBin;
    const resolved = resolveInsideTarget(canonicalTarget, baseRel, "any", false);
    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason === "escape" ? "setup-symlink-escape" : "setup-install-failed",
        detail: "Cannot resolve command executable " + bin + ": " + resolved.detail,
      };
    }
    candidate = resolved.canonical;
  }
  if (basename(candidate) === "git") {
    return {
      ok: false,
      reason: "setup-install-failed",
      detail: "Setup command cannot invoke git directly through resolveProgram.",
    };
  }
  const program = await resolveProgram(candidate, env.PATH ?? "");
  if (program === undefined) {
    return {
      ok: false,
      reason: "setup-install-failed",
      detail: "Command executable not found: " + bin,
    };
  }
  return { ok: true, program };
}

function makeDefaultCommandRunner(canonicalTarget: string): InternalCommandRunner {
  return async (command, cwd, timeoutMs, env) => {
    const [bin, ...args] = command;
    const resolved = await resolveExecutable(bin, cwd, canonicalTarget, env);
    if (!resolved.ok) {
      return {
        result: {
          ok: false,
          exitCode: null,
          signal: null,
          timedOut: false,
          groupSurvived: false,
          stdout: "",
          stderr: "",
          truncated: false,
          error: resolved.detail,
        },
        failureReason: resolved.reason,
      };
    }
    const result = await superviseSetupCommand(resolved.program, args, {
      cwd,
      env,
      timeoutMs,
      maxOutputBytes: 1024 * 1024,
      captureMode: "tail",
    });
    return { result, failureReason: undefined };
  };
}

function wrapExternalCommandRunner(runner: SetupCommandRunner): InternalCommandRunner {
  return async (command, cwd, timeoutMs, env) => ({
    result: await runner(command, cwd, timeoutMs, env),
    failureReason: undefined,
  });
}

function makeDefaultToolchainRunner(
  canonicalTarget: string,
  env: NodeJS.ProcessEnv,
): ToolchainRunner {
  return async (command, cwd) => {
    const [bin, ...args] = command;
    const resolved = await resolveExecutable(bin, cwd, canonicalTarget, env);
    if (!resolved.ok) {
      return { ok: false, stdout: "", detail: resolved.detail };
    }
    const res = await superviseSetupCommand(resolved.program, args, {
      cwd,
      env,
      timeoutMs: defaultToolchainTimeoutMs,
      maxOutputBytes: fingerprintDefaultMaxToolchainBytes + 1,
      captureMode: "head",
    });
    if (!res.ok) {
      return {
        ok: false,
        stdout: "",
        detail:
          res.error ??
          "toolchain command " +
            bin +
            " failed (exit " +
            String(res.exitCode ?? res.signal ?? "unknown") +
            ")",
      };
    }
    if (res.truncated) {
      return { ok: true, stdout: "x".repeat(fingerprintDefaultMaxToolchainBytes + 1) };
    }
    return { ok: true, stdout: res.stdout };
  };
}

function combinedOutput(result: SetupCommandResult): string {
  if (result.stdout === "") return result.stderr;
  if (result.stderr === "") return result.stdout;
  return result.stdout + "\n" + result.stderr;
}

function shouldRetryCommand(result: SetupCommandResult, retry: RetryPolicy | undefined): boolean {
  if (retry === undefined) return false;
  if (
    result.timedOut ||
    result.groupSurvived ||
    result.exitCode === null ||
    result.exitCode === 0
  ) {
    return false;
  }
  if (retry.onAnyNonZero === true) return true;
  if (retry.onTokens !== undefined) {
    const text = combinedOutput(result);
    return retry.onTokens.some((token) => text.includes(token));
  }
  return false;
}

function buildRetryCommand(
  command: readonly [string, ...string[]],
  retry: RetryPolicy,
): readonly [string, ...string[]] {
  const [bin, ...args] = command;
  if (retry.replaceArgs !== undefined) {
    return [bin, ...retry.replaceArgs];
  }
  if (retry.withoutArgs !== undefined) {
    const drop = new Set(retry.withoutArgs);
    return [bin, ...args.filter((arg) => !drop.has(arg))];
  }
  return command;
}

function summarizeCommandFailure(
  stepId: string,
  result: SetupCommandResult,
  retried: boolean,
  hasRetryPolicy: boolean,
): string {
  const stdoutBytes = Buffer.byteLength(result.stdout, "utf8");
  const stderrBytes = Buffer.byteLength(result.stderr, "utf8");
  const counts =
    "stdout " +
    String(stdoutBytes) +
    " B, stderr " +
    String(stderrBytes) +
    " B" +
    (result.truncated ? ", truncated" : "");
  const retryNote = retried
    ? ", retried"
    : hasRetryPolicy
      ? result.timedOut || result.groupSurvived
        ? ", no retry"
        : ", retry trigger not matched"
      : "";
  if (result.timedOut) {
    return (
      "Step " +
      stepId +
      " timed out and its process group was terminated (" +
      counts +
      retryNote +
      ")."
    );
  }
  if (result.groupSurvived) {
    return (
      "Step " +
      stepId +
      " failed and a descendant process group survived termination (" +
      counts +
      retryNote +
      ")."
    );
  }
  if (result.error !== undefined && result.error !== "") {
    return "Step " + stepId + " failed: " + sanitizeDiagnostic(result.error);
  }
  const status =
    result.exitCode !== null
      ? "exit " + String(result.exitCode)
      : "signal " + String(result.signal ?? "unknown");
  return "Step " + stepId + " failed (" + status + ", " + counts + retryNote + ").";
}

function checkCopyTargetReady(
  canonicalTarget: string,
  relPath: string,
  existing: CopyStep["existing"],
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "escape" | "missing" | "invalid" } {
  if (!validateSafeRelativePath(relPath, false)) {
    return { ok: false, reason: "invalid" };
  }
  const normRoot = normalizeDirPath(canonicalTarget);
  const segments = relPath.split("/");
  let cur = normRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i] as string;
    cur = cur === "/" ? "/" + seg : cur + "/" + seg;
    let st: BigIntStats;
    try {
      st = lstatSync(cur, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "escape" };
    if (!st.isDirectory()) return { ok: false, reason: "invalid" };
  }
  const leafName = segments[segments.length - 1] as string;
  const leafPath = cur === "/" ? "/" + leafName : cur + "/" + leafName;
  let leafStat: BigIntStats;
  try {
    leafStat = lstatSync(leafPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
  }
  if (existing === "preserve") {
    return { ok: true };
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

function checkMergeDirReady(
  canonicalPrimary: string,
  canonicalTarget: string,
  source: VerifiedSource,
  step: MergeStep,
  excludes: readonly string[],
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "missing" | "escape" | "exclusion";
      readonly detail: string;
    } {
  if (!validateSafeRelativePath(step.targetDir, false)) {
    return {
      ok: false,
      reason: "missing",
      detail: "Merge destination " + step.targetDir + " is invalid.",
    };
  }
  // Inspect targetDir segments with lstatSync only so --check matches
  // mergeDirectoryAnchored: existing symlink or non-directory targets are skipped
  // without traversal, while absent targetDir still scans source for .git and
  // symlink escapes before reporting missing.
  const normTarget = normalizeDirPath(canonicalTarget);
  const targetSegments = step.targetDir.split("/");
  let dstRoot = normTarget;
  let targetMissing = false;
  let firstMissing: { readonly detail: string } | undefined;
  for (const seg of targetSegments) {
    dstRoot = dstRoot === "/" ? "/" + seg : dstRoot + "/" + seg;
    let st: BigIntStats;
    try {
      st = lstatSync(dstRoot, { bigint: true });
    } catch {
      targetMissing = true;
      firstMissing = { detail: "Merge destination " + step.targetDir + " is missing." };
      break;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: true };
    }
  }
  const normPrimary = normalizeDirPath(canonicalPrimary);
  const canonicalSrcRel = source.canonicalPath.slice(normPrimary.length + 1);
  const srcAlias: MergeSrcAlias = {
    canonicalSrcRel,
    configuredSrcDir: step.sourceDir,
    sourceRelPath: source.relPath,
  };
  const walk = (
    srcDir: string,
    dstDir: string | undefined,
    srcRel: string,
    dstRel: string,
    depth: number,
  ):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason: "missing" | "escape" | "exclusion";
        readonly detail: string;
      } => {
    if (depth >= 64) {
      return { ok: false, reason: "missing", detail: "Merge source depth exceeded limit." };
    }
    let names: string[];
    try {
      names = readdirSync(srcDir).sort();
    } catch {
      return {
        ok: false,
        reason: "missing",
        detail: "Cannot inspect merge source " + srcRel + ".",
      };
    }
    for (const name of names) {
      if (name === "." || name === "..") continue;
      if (name === ".git") {
        return {
          ok: false,
          reason: "exclusion",
          detail:
            "Refusing to merge .git entry " + (srcRel === "" ? name : srcRel + "/" + name) + ".",
        };
      }
      const nextSrcRel = srcRel === "" ? name : srcRel + "/" + name;
      const nextDstRel = dstRel === "" ? name : dstRel + "/" + name;
      if (
        isExcludedMergePath(nextSrcRel, srcAlias, excludes) ||
        matchesExclude(nextDstRel, excludes)
      ) {
        continue;
      }
      const srcPath = join(srcDir, name);
      const dstPath = dstDir === undefined ? undefined : join(dstDir, name);
      let srcStat: BigIntStats;
      try {
        srcStat = lstatSync(srcPath, { bigint: true });
      } catch {
        continue;
      }
      if (srcStat.isDirectory()) {
        let nextDstDir: string | undefined;
        if (dstPath !== undefined) {
          let dstStat: BigIntStats | undefined;
          try {
            dstStat = lstatSync(dstPath, { bigint: true });
          } catch {
            firstMissing ??= { detail: "Missing merged directory " + nextDstRel + "." };
          }
          if (dstStat !== undefined) {
            // Existing non-directory or symlink target entries are preserved by merge (skippedTarget).
            if (!dstStat.isDirectory() || dstStat.isSymbolicLink()) continue;
            nextDstDir = dstPath;
          }
        } else {
          firstMissing ??= { detail: "Missing merged directory " + nextDstRel + "." };
        }
        const sub = walk(srcPath, nextDstDir, nextSrcRel, nextDstRel, depth + 1);
        if (!sub.ok) return sub;
      } else if (srcStat.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(srcPath);
        } catch {
          return {
            ok: false,
            reason: "missing",
            detail: "Cannot read merge source symlink " + nextSrcRel + ".",
          };
        }
        const targetCheck = inspectMergeSymlinkTarget(
          canonicalPrimary,
          srcRel,
          linkTarget,
          excludes,
          srcAlias,
        );
        if (targetCheck.status === "excluded") continue;
        if (targetCheck.status === "escape") {
          return {
            ok: false,
            reason: "escape",
            detail: "Merge source symlink " + nextSrcRel + " escapes primary checkout.",
          };
        }
        const dstLinkCheck = validateMergeSymlinkForTarget(
          canonicalTarget,
          dstRel,
          linkTarget,
          excludes,
        );
        if (dstLinkCheck.status === "excluded") continue;
        if (dstLinkCheck.status === "escape") {
          return {
            ok: false,
            reason: "escape",
            detail: "Merge source symlink " + nextSrcRel + " is invalid for target checkout.",
          };
        }
        if (dstPath === undefined) {
          firstMissing ??= { detail: "Missing merged entry " + nextDstRel + "." };
        } else {
          try {
            lstatSync(dstPath, { bigint: true });
          } catch {
            firstMissing ??= { detail: "Missing merged entry " + nextDstRel + "." };
          }
        }
      } else if (dstPath === undefined) {
        firstMissing ??= { detail: "Missing merged entry " + nextDstRel + "." };
      } else {
        try {
          lstatSync(dstPath, { bigint: true });
        } catch {
          firstMissing ??= { detail: "Missing merged entry " + nextDstRel + "." };
        }
      }
    }
    return { ok: true };
  };
  const walked = walk(
    source.canonicalPath,
    targetMissing ? undefined : dstRoot,
    canonicalSrcRel,
    step.targetDir,
    0,
  );
  if (!walked.ok) return walked;
  if (firstMissing !== undefined) {
    return { ok: false, reason: "missing", detail: firstMissing.detail };
  }
  return { ok: true };
}

function stepRemainingIds(steps: readonly SetupStep[], fromIndex: number): string[] {
  const out: string[] = [];
  for (let i = fromIndex; i < steps.length; i++) {
    out.push((steps[i] as SetupStep).id);
  }
  return out;
}

function copyRemainingPaths(step: CopyStep, fromIndex: number): string[] {
  const out: string[] = [];
  for (let i = fromIndex; i < step.paths.length; i++) {
    out.push(step.paths[i] as string);
  }
  return out;
}

function fingerprintBaseOptions(
  projectId: string,
  stepId: string,
  canonicalTarget: string,
  spec: NonNullable<CommandStep["fingerprint"]>,
  runToolchain: ToolchainRunner,
  options: RunWorktreeSetupOptions,
) {
  return {
    projectId,
    stepId,
    canonicalTarget,
    spec,
    runToolchain,
    ...(options.stateHome !== undefined ? { stateHome: options.stateHome } : {}),
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.readFdPath !== undefined ? { readFdPath: options.readFdPath } : {}),
  };
}

function procFsSeams(options: RunWorktreeSetupOptions) {
  return {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.readFdPath !== undefined ? { readFdPath: options.readFdPath } : {}),
    ...(options.readFdinfo !== undefined ? { readFdinfo: options.readFdinfo } : {}),
    ...(options.readMountinfo !== undefined ? { readMountinfo: options.readMountinfo } : {}),
  };
}

function readSmallNoFollowFile(
  filePath: string,
): { readonly ok: true; readonly text: string; readonly pin: InodePin } | { readonly ok: false } {
  let fd: number | undefined;
  try {
    const listed = lstatSync(filePath, { bigint: true });
    if (listed.isSymbolicLink() || !listed.isFile() || listed.size > BigInt(maxGitPointerBytes)) {
      return { ok: false };
    }
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
    );
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.size > BigInt(maxGitPointerBytes)
    ) {
      return { ok: false };
    }
    const buf = Buffer.alloc(maxGitPointerBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > maxGitPointerBytes) return { ok: false };
    }
    const text = utf8Fatal.decode(buf.subarray(0, len));
    return {
      ok: true,
      text,
      pin: Object.freeze({
        dev: String(opened.dev),
        ino: String(opened.ino),
        birthtimeNs: String(opened.birthtimeNs),
      }),
    };
  } catch {
    return { ok: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore descriptor close errors during cleanup.
      }
    }
  }
}

async function inspectLinkedWorktreeGitMeta(
  canonicalTarget: string,
  options: RunWorktreeSetupOptions,
): Promise<
  | {
      readonly found: true;
      readonly repoCommon: string;
      readonly canonicalAdmin: string;
      readonly gitFilePin: InodePin;
    }
  | { readonly found: false }
> {
  const dotGit = readSmallNoFollowFile(join(canonicalTarget, ".git"));
  if (!dotGit.ok) return { found: false };
  const trimmed = dotGit.text.replace(/\r?\n$/u, "");
  if (!trimmed.startsWith("gitdir: ")) return { found: false };
  const rawAdmin = trimmed.slice("gitdir: ".length);
  if (rawAdmin === "" || rawAdmin.includes("\0") || controlChars.test(rawAdmin)) {
    return { found: false };
  }
  const absAdmin = isAbsolute(rawAdmin) ? rawAdmin : resolve(canonicalTarget, rawAdmin);
  const adminCanon = canonicalizePath(absAdmin);
  if (!adminCanon.ok) return { found: false };
  try {
    const adminStat = lstatSync(adminCanon.canonical, { bigint: true });
    if (adminStat.isSymbolicLink() || !adminStat.isDirectory()) return { found: false };
  } catch {
    return { found: false };
  }

  let repoCommon: string | undefined;
  const commonFile = readSmallNoFollowFile(join(adminCanon.canonical, "commondir"));
  if (commonFile.ok) {
    const rawCommon = commonFile.text.replace(/\r?\n$/u, "");
    if (rawCommon !== "" && !rawCommon.includes("\0") && !controlChars.test(rawCommon)) {
      const absCommon = isAbsolute(rawCommon)
        ? rawCommon
        : resolve(adminCanon.canonical, rawCommon);
      const commonCanon = canonicalizePath(absCommon);
      if (commonCanon.ok) {
        try {
          const commonStat = lstatSync(commonCanon.canonical, { bigint: true });
          if (!commonStat.isSymbolicLink() && commonStat.isDirectory()) {
            repoCommon = commonCanon.canonical;
          }
        } catch {
          // Fall through to git discovery fallback.
        }
      }
    }
  }

  if (repoCommon === undefined) {
    try {
      const raw = await discoverGit(
        undefined,
        canonicalTarget,
        options.cwd ?? process.cwd(),
        "common-dir",
        options.git,
      );
      const decoded = utf8Fatal.decode(raw).replace(/\r?\n$/u, "");
      if (isAbsolute(decoded) && !decoded.includes("\0") && !controlChars.test(decoded)) {
        const commonCanon = canonicalizePath(decoded);
        if (commonCanon.ok) {
          const commonStat = lstatSync(commonCanon.canonical, { bigint: true });
          if (!commonStat.isSymbolicLink() && commonStat.isDirectory()) {
            repoCommon = commonCanon.canonical;
          }
        }
      }
    } catch {
      return { found: false };
    }
  }

  if (repoCommon === undefined) return { found: false };
  return {
    found: true,
    repoCommon,
    canonicalAdmin: adminCanon.canonical,
    gitFilePin: dotGit.pin,
  };
}

async function runCommandStep(
  step: CommandStep,
  config: ProjectWorktreeConfig,
  canonicalTarget: string,
  childEnv: NodeJS.ProcessEnv,
  runCmd: InternalCommandRunner,
  runToolchain: ToolchainRunner,
  options: RunWorktreeSetupOptions,
): Promise<
  | { readonly ok: true; readonly outcome: SetupStepOutcome }
  | {
      readonly ok: false;
      readonly reason: "setup-symlink-escape" | "setup-install-failed";
      readonly outcome: SetupStepOutcome;
      readonly detail: string;
    }
> {
  const cwdRel = step.cwd ?? ".";
  const cwdCheck = resolveInsideTarget(canonicalTarget, cwdRel, "dir", true);
  if (!cwdCheck.ok) {
    const reason = cwdCheck.reason === "escape" ? "setup-symlink-escape" : "setup-install-failed";
    const detail = "Step " + step.id + " cwd " + cwdRel + " is invalid: " + cwdCheck.detail;
    const outcome: SetupStepOutcome = { id: step.id, kind: "command", status: "failed", detail };
    return { ok: false, reason, outcome, detail };
  }

  let beforeDigest: string | undefined;
  if (step.fingerprint !== undefined) {
    const fpCheck = await checkSetupFingerprint(
      fingerprintBaseOptions(
        config.projectId,
        step.id,
        canonicalTarget,
        step.fingerprint,
        runToolchain,
        options,
      ),
    );
    if (fpCheck.fresh) {
      const outcome: SetupStepOutcome = { id: step.id, kind: "command", status: "fresh" };
      return { ok: true, outcome };
    }
    if (fpCheck.digest === undefined) {
      const reason =
        fpCheck.reason === "input-escape" ? "setup-symlink-escape" : "setup-install-failed";
      const detail = "Step " + step.id + " fingerprint failed: " + fpCheck.detail;
      const outcome: SetupStepOutcome = { id: step.id, kind: "command", status: "failed", detail };
      return { ok: false, reason, outcome, detail };
    }
    beforeDigest = fpCheck.digest;
  }

  let retried = false;
  let cmdOut = await runCmd(step.command, cwdCheck.canonical, step.timeoutMs, childEnv);
  if (!cmdOut.result.ok && shouldRetryCommand(cmdOut.result, step.retry)) {
    retried = true;
    const retryCmd = buildRetryCommand(step.command, step.retry as RetryPolicy);
    cmdOut = await runCmd(retryCmd, cwdCheck.canonical, step.timeoutMs, childEnv);
  }
  if (!cmdOut.result.ok) {
    const reason = cmdOut.failureReason ?? "setup-install-failed";
    const detail = summarizeCommandFailure(
      step.id,
      cmdOut.result,
      retried,
      step.retry !== undefined,
    );
    const outcome: SetupStepOutcome = {
      id: step.id,
      kind: "command",
      status: "failed",
      retried,
      detail,
    };
    return { ok: false, reason, outcome, detail };
  }

  if (step.fingerprint !== undefined && beforeDigest !== undefined) {
    await writeStableSetupFingerprint({
      ...fingerprintBaseOptions(
        config.projectId,
        step.id,
        canonicalTarget,
        step.fingerprint,
        runToolchain,
        options,
      ),
      before: { digest: beforeDigest },
    });
  }

  const outcome: SetupStepOutcome = {
    id: step.id,
    kind: "command",
    status: "completed",
    ...(retried ? { retried: true } : {}),
  };
  return { ok: true, outcome };
}

export async function runWorktreeSetup(options: RunWorktreeSetupOptions): Promise<SetupResult> {
  if (process.argv[0] === "scriptc") closeInherited();
  const mode: "setup" | "check" = options.check === true ? "check" : "setup";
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
      completed: [],
      pending: [],
      detail: loaded.detail,
      next: loaded.next,
    };
  }
  const config = loaded.config;
  const baseEnv = options.env ?? process.env;
  const childEnv = buildChildEnv(baseEnv);
  const repair = config.commands.setup;

  const preflight = await preflightSetup({
    config,
    target: options.target,
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.git !== undefined ? { git: options.git } : {}),
    ...(options.allowTmpTarget !== undefined ? { allowTmpTarget: options.allowTmpTarget } : {}),
    ...procFsSeams(options),
    repairCommand: repair,
  });

  // WL-setup-primary: exact primary checkout runs phase: "install" commands
  // only with zero copies, merges, or allocations. Subdirectories of primary
  // do NOT set exactPrimary and fail closed below.
  if (
    !preflight.ok &&
    preflight.reason === "setup-target-is-primary" &&
    preflight.exactPrimary === true &&
    preflight.path !== undefined
  ) {
    const canonicalTarget = preflight.path;
    const installSteps = config.steps.filter(
      (step): step is CommandStep => step.kind === "command" && step.phase === "install",
    );
    const runCmd =
      options.runCommand !== undefined
        ? wrapExternalCommandRunner(options.runCommand)
        : makeDefaultCommandRunner(canonicalTarget);
    const runToolchain =
      options.runToolchain ?? makeDefaultToolchainRunner(canonicalTarget, childEnv);
    const completed: SetupStepOutcome[] = [];

    if (mode === "check") {
      const issues: string[] = [];
      let firstFailed: SetupStepOutcome | undefined;
      let escapeDetected = false;
      for (const step of installSteps) {
        if (step.fingerprint === undefined) {
          completed.push({ id: step.id, kind: "command", status: "skipped" });
          continue;
        }
        const fpCheck = await checkSetupFingerprint(
          fingerprintBaseOptions(
            config.projectId,
            step.id,
            canonicalTarget,
            step.fingerprint,
            runToolchain,
            options,
          ),
        );
        if (fpCheck.fresh) {
          completed.push({ id: step.id, kind: "command", status: "fresh" });
        } else {
          const detail =
            fpCheck.missingInstalledPaths !== undefined && fpCheck.missingInstalledPaths.length > 0
              ? step.id + " missing " + fpCheck.missingInstalledPaths.join(", ")
              : step.id + " " + fpCheck.reason;
          issues.push(detail);
          if (fpCheck.reason === "input-escape") escapeDetected = true;
          firstFailed ??= { id: step.id, kind: "command", status: "stale", detail };
        }
      }
      if (issues.length > 0) {
        return {
          ok: false,
          mode: "primary",
          reason: escapeDetected ? "setup-symlink-escape" : "setup-incomplete",
          projectId: config.projectId,
          canonicalPrimary: canonicalTarget,
          canonicalTarget,
          completed,
          ...(firstFailed !== undefined ? { failed: firstFailed } : {}),
          pending: [],
          detail: sanitizeDiagnostic("Primary checkout install incomplete: " + issues.join("; ")),
          next: repair,
        };
      }
      return {
        ok: true,
        mode: "primary",
        projectId: config.projectId,
        canonicalPrimary: canonicalTarget,
        canonicalTarget,
        completed,
        pending: [],
      };
    }

    for (let i = 0; i < installSteps.length; i++) {
      const step = installSteps[i] as CommandStep;
      const stepRes = await runCommandStep(
        step,
        config,
        canonicalTarget,
        childEnv,
        runCmd,
        runToolchain,
        options,
      );
      if (!stepRes.ok) {
        return {
          ok: false,
          mode: "primary",
          reason: stepRes.reason,
          projectId: config.projectId,
          canonicalPrimary: canonicalTarget,
          canonicalTarget,
          completed,
          failed: stepRes.outcome,
          pending: installSteps.slice(i + 1).map((s) => s.id),
          detail: sanitizeDiagnostic(stepRes.detail),
          next: repair,
        };
      }
      completed.push(stepRes.outcome);
    }

    return {
      ok: true,
      mode: "primary",
      projectId: config.projectId,
      canonicalPrimary: canonicalTarget,
      canonicalTarget,
      completed,
      pending: [],
    };
  }

  if (!preflight.ok) {
    return {
      ok: false,
      mode,
      reason: preflight.reason,
      projectId: config.projectId,
      completed: [],
      pending: stepRemainingIds(config.steps, 0),
      detail: preflight.detail,
      next: preflight.next,
    };
  }

  const { canonicalPrimary, canonicalTarget, sourceMode } = preflight;
  const runCmd =
    options.runCommand !== undefined
      ? wrapExternalCommandRunner(options.runCommand)
      : makeDefaultCommandRunner(canonicalTarget);
  const runToolchain =
    options.runToolchain ?? makeDefaultToolchainRunner(canonicalTarget, childEnv);

  const requiredByStep = new Map<string, VerifiedSource[]>();
  for (const src of preflight.requiredSources) {
    const list = requiredByStep.get(src.stepId);
    if (list === undefined) requiredByStep.set(src.stepId, [src]);
    else list.push(src);
  }

  if (mode === "check") {
    const completed: SetupStepOutcome[] = [];
    const issues: string[] = [];
    let firstFailed: SetupStepOutcome | undefined;
    let escapeDetected = false;
    let exclusionDetected = false;

    for (const step of config.steps) {
      if (step.kind === "copy") {
        const sources = requiredByStep.get(step.id) ?? [];
        if (sources.length === 0) {
          completed.push({ id: step.id, kind: "copy", status: "skipped" });
          continue;
        }
        let stepOk = true;
        for (const src of sources) {
          const check = checkCopyTargetReady(canonicalTarget, src.relPath, step.existing);
          if (!check.ok) {
            stepOk = false;
            const detail = step.id + " " + check.reason + " " + src.relPath;
            issues.push(detail);
            if (check.reason === "escape") escapeDetected = true;
            firstFailed ??= {
              id: step.id,
              kind: "copy",
              status: "missing",
              path: src.relPath,
              detail,
            };
          }
        }
        if (stepOk) completed.push({ id: step.id, kind: "copy", status: "completed" });
        continue;
      }

      if (step.kind === "merge") {
        const sources = requiredByStep.get(step.id) ?? [];
        if (sources.length === 0) {
          completed.push({ id: step.id, kind: "merge", status: "skipped" });
          continue;
        }
        const effectiveExcludes =
          step.exclude === undefined ? config.exclude : [...config.exclude, ...step.exclude];
        const mergeCheck = checkMergeDirReady(
          canonicalPrimary,
          canonicalTarget,
          sources[0] as VerifiedSource,
          step,
          effectiveExcludes,
        );
        if (!mergeCheck.ok) {
          issues.push(step.id + " " + mergeCheck.detail);
          if (mergeCheck.reason === "escape") escapeDetected = true;
          if (mergeCheck.reason === "exclusion") exclusionDetected = true;
          firstFailed ??= {
            id: step.id,
            kind: "merge",
            status: mergeCheck.reason === "exclusion" ? "failed" : "missing",
            path: step.targetDir,
            detail: mergeCheck.detail,
          };
        } else {
          completed.push({ id: step.id, kind: "merge", status: "completed", path: step.targetDir });
        }
        continue;
      }

      // command step
      if (step.fingerprint === undefined) {
        completed.push({ id: step.id, kind: "command", status: "skipped" });
        continue;
      }
      const fpCheck = await checkSetupFingerprint(
        fingerprintBaseOptions(
          config.projectId,
          step.id,
          canonicalTarget,
          step.fingerprint,
          runToolchain,
          options,
        ),
      );
      if (fpCheck.fresh) {
        completed.push({ id: step.id, kind: "command", status: "fresh" });
      } else {
        const detail =
          fpCheck.missingInstalledPaths !== undefined && fpCheck.missingInstalledPaths.length > 0
            ? step.id + " missing " + fpCheck.missingInstalledPaths.join(", ")
            : step.id + " " + fpCheck.reason;
        issues.push(detail);
        if (fpCheck.reason === "input-escape") escapeDetected = true;
        firstFailed ??= { id: step.id, kind: "command", status: "stale", detail };
      }
    }

    if (issues.length > 0) {
      return {
        ok: false,
        mode: "check",
        reason: escapeDetected
          ? "setup-symlink-escape"
          : exclusionDetected
            ? "setup-exclusion-violation"
            : "setup-incomplete",
        projectId: config.projectId,
        canonicalPrimary,
        canonicalTarget,
        sourceMode,
        completed,
        ...(firstFailed !== undefined ? { failed: firstFailed } : {}),
        pending: [],
        detail: sanitizeDiagnostic("Worktree setup incomplete: " + issues.join("; ")),
        next: repair,
      };
    }

    return {
      ok: true,
      mode: "check",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
    };
  }

  // Phase B: execute steps in configured order.
  const completed: SetupStepOutcome[] = [];
  for (let i = 0; i < config.steps.length; i++) {
    const step = config.steps[i] as (typeof config.steps)[number];

    if (step.kind === "copy") {
      const sources = requiredByStep.get(step.id) ?? [];
      if (sources.length === 0) {
        completed.push({ id: step.id, kind: "copy", status: "skipped" });
        continue;
      }
      const effectiveExcludes =
        step.exclude === undefined ? config.exclude : [...config.exclude, ...step.exclude];
      const sourceByPath = new Map<string, VerifiedSource>();
      for (const src of sources) sourceByPath.set(src.relPath, src);
      for (let p = 0; p < step.paths.length; p++) {
        const relPath = step.paths[p] as string;
        const src = sourceByPath.get(relPath);
        if (src === undefined) {
          completed.push({ id: step.id, kind: "copy", status: "skipped", path: relPath });
          continue;
        }
        const copyRes = copyFileAnchored({
          canonicalPrimary,
          canonicalTarget,
          source: src,
          existing: step.existing,
          excludes: effectiveExcludes,
          ...procFsSeams(options),
        });
        if (!copyRes.ok) {
          const detail = sanitizeDiagnostic(
            "Step " + step.id + " copy failed for " + copyRes.path + ": " + copyRes.detail,
          );
          return {
            ok: false,
            mode: "setup",
            reason: copyRes.reason,
            projectId: config.projectId,
            canonicalPrimary,
            canonicalTarget,
            sourceMode,
            completed,
            failed: {
              id: step.id,
              kind: "copy",
              status: "failed",
              path: copyRes.path,
              detail,
            },
            pending: [...copyRemainingPaths(step, p + 1), ...stepRemainingIds(config.steps, i + 1)],
            detail,
            next: repair,
          };
        }
        completed.push({
          id: step.id,
          kind: "copy",
          status: copyRes.status === "copied" ? "completed" : "preserved",
          path: copyRes.path,
        });
      }
      continue;
    }

    if (step.kind === "merge") {
      const sources = requiredByStep.get(step.id) ?? [];
      if (sources.length === 0) {
        completed.push({ id: step.id, kind: "merge", status: "skipped", path: step.targetDir });
        continue;
      }
      const effectiveExcludes =
        step.exclude === undefined ? config.exclude : [...config.exclude, ...step.exclude];
      const mergeRes = mergeDirectoryAnchored({
        canonicalPrimary,
        canonicalTarget,
        source: sources[0] as VerifiedSource,
        step,
        excludes: effectiveExcludes,
        ...procFsSeams(options),
      });
      if (!mergeRes.ok) {
        const detail = sanitizeDiagnostic(
          "Step " +
            step.id +
            " merge failed" +
            (mergeRes.path !== undefined ? " for " + mergeRes.path : "") +
            ": " +
            mergeRes.detail,
        );
        return {
          ok: false,
          mode: "setup",
          reason: mergeRes.reason,
          projectId: config.projectId,
          canonicalPrimary,
          canonicalTarget,
          sourceMode,
          completed,
          failed: {
            id: step.id,
            kind: "merge",
            status: "failed",
            ...(mergeRes.path !== undefined ? { path: mergeRes.path } : {}),
            detail,
          },
          pending: stepRemainingIds(config.steps, i + 1),
          detail,
          next: repair,
        };
      }
      completed.push({
        id: step.id,
        kind: "merge",
        status: mergeRes.status === "merged" ? "completed" : "preserved",
        path: step.targetDir,
      });
      continue;
    }

    const stepRes = await runCommandStep(
      step,
      config,
      canonicalTarget,
      childEnv,
      runCmd,
      runToolchain,
      options,
    );
    if (!stepRes.ok) {
      return {
        ok: false,
        mode: "setup",
        reason: stepRes.reason,
        projectId: config.projectId,
        canonicalPrimary,
        canonicalTarget,
        sourceMode,
        completed,
        failed: stepRes.outcome,
        pending: stepRemainingIds(config.steps, i + 1),
        detail: sanitizeDiagnostic(stepRes.detail),
        next: repair,
      };
    }
    completed.push(stepRes.outcome);
  }

  const effectiveJournalRoot =
    options.journalRoot ??
    (options.stateHome !== undefined && options.stateHome !== ""
      ? join(normalizeDirPath(options.stateHome), "swarmready", "journal")
      : defaultJournalDir(baseEnv));

  if (effectiveJournalRoot === undefined) {
    return {
      ok: false,
      mode: "setup",
      reason: "setup-install-failed",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic(
        "Failed to persist setup owner receipt: cannot determine journal root without journalRoot, stateHome, XDG_STATE_HOME, or HOME.",
      ),
      next: repair,
    };
  }
  if (isTmpPath(effectiveJournalRoot)) {
    return {
      ok: false,
      mode: "setup",
      reason: "setup-install-failed",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic(
        "Failed to persist setup owner receipt: Journal directory must not be under /tmp.",
      ),
      next: repair,
    };
  }

  const meta = await inspectLinkedWorktreeGitMeta(canonicalTarget, options);
  if (!meta.found) {
    return {
      ok: false,
      mode: "setup",
      reason: "setup-target-invalid",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic(
        "Cannot record setup owner receipt: target checkout lacks a readable linked Git .git pointer and admin directory.",
      ),
      next: repair,
    };
  }

  const targetPinResult = captureTargetPin(canonicalTarget, {
    allowTmpfsForTest: options.allowTmpfsForTest === true || options.allowTmpTarget === true,
    ...procFsSeams(options),
  });
  if (!targetPinResult.ok) {
    return {
      ok: false,
      mode: "setup",
      reason:
        targetPinResult.problem === "symlink" ? "setup-symlink-escape" : "setup-target-invalid",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic(
        "Cannot capture target directory identity pin: " + targetPinResult.detail,
      ),
      next: repair,
    };
  }
  const created = createSetupOwnerReceipt({
    projectId: config.projectId,
    repoCommon: meta.repoCommon,
    canonicalTarget,
    canonicalAdmin: meta.canonicalAdmin,
    targetPin: targetPinResult.pin,
    gitFilePin: meta.gitFilePin,
  });
  if (!created.ok) {
    return {
      ok: false,
      mode: "setup",
      reason: "setup-install-failed",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic("Cannot construct setup owner receipt: " + created.detail),
      next: repair,
    };
  }
  const hasDirCheck =
    options.readMountinfo !== undefined ||
    options.readFdinfo !== undefined ||
    options.readFdPath !== undefined;
  const dirCheck: DirectoryCheckOptions | undefined = hasDirCheck
    ? {
        ...(options.readMountinfo !== undefined ? { readMountinfo: options.readMountinfo } : {}),
        ...(options.readFdinfo !== undefined ? { readFdinfo: options.readFdinfo } : {}),
        ...(options.readFdPath !== undefined ? { readFdPath: options.readFdPath } : {}),
      }
    : undefined;
  const written = writeSetupOwnerReceipt({
    receipt: created.receipt,
    journalRoot: effectiveJournalRoot,
    ...(options.expectedUid !== undefined ? { expectedUid: options.expectedUid } : {}),
    ...(options.allowTmpfsForTest !== undefined
      ? { allowTmpfsForTest: options.allowTmpfsForTest }
      : {}),
    ...(dirCheck !== undefined ? { dirCheck } : {}),
  });
  if (!written.ok) {
    return {
      ok: false,
      mode: "setup",
      reason: "setup-install-failed",
      projectId: config.projectId,
      canonicalPrimary,
      canonicalTarget,
      sourceMode,
      completed,
      pending: [],
      detail: sanitizeDiagnostic("Failed to persist setup owner receipt: " + written.detail),
      next: repair,
    };
  }

  return {
    ok: true,
    mode: "setup",
    projectId: config.projectId,
    canonicalPrimary,
    canonicalTarget,
    sourceMode,
    completed,
    pending: [],
  };
}
