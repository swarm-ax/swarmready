import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { shellQuote } from "../shared/output.ts";
import { closeOnExec, currentUid } from "./lock-dir.ts";
import { matches } from "./pattern.ts";
import { hasUserinfo } from "./remote-url.ts";

export const setupConfigVersion = 1 as const;
export const setupConfigMaxBytes = 65536;
export const setupCommandMaxLength = 4096;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;

export type ExistingPolicy = "preserve" | "overwrite";
export type MissingPolicy = "fail" | "skip";

export interface RetryPolicy {
  readonly onTokens?: readonly string[];
  readonly onAnyNonZero?: true;
  readonly withoutArgs?: readonly string[];
  readonly replaceArgs?: readonly string[];
  readonly maxRetries: 1;
}

export interface InstallFingerprintSpec {
  readonly inputs: readonly string[];
  readonly toolchainCommands: readonly (readonly [string, ...string[]])[];
  readonly installedPaths: readonly string[];
}

export interface CommandStep {
  readonly kind: "command";
  readonly id: string;
  readonly command: readonly [string, ...string[]];
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly retry?: RetryPolicy;
  readonly fingerprint?: InstallFingerprintSpec;
  readonly phase: "install" | "post-install";
}

export interface CopyStep {
  readonly kind: "copy";
  readonly id: string;
  readonly from: "primary";
  readonly paths: readonly string[];
  readonly existing: ExistingPolicy;
  readonly missing: MissingPolicy;
  readonly exclude?: readonly string[];
}

export interface MergeStep {
  readonly kind: "merge";
  readonly id: string;
  readonly from: "primary";
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly missing: MissingPolicy;
  readonly fileMode: 0o600 | 0o400;
  readonly dirMode: 0o700 | 0o500;
  readonly symlinks: "preserve";
  readonly exclude?: readonly string[];
}

export type SetupStep = CommandStep | CopyStep | MergeStep;

export interface ProfilePortSpec {
  readonly name: string;
  readonly base: number;
  readonly stride?: number;
}

export interface ProfileConfig {
  readonly allocate: "on-demand";
  readonly projectId: string;
  readonly slotCount: number;
  readonly ports: readonly ProfilePortSpec[];
  readonly sharedReservedSlots?: readonly number[];
  readonly cachePath: string;
  readonly command?: readonly [string, ...string[]];
  readonly timeoutMs?: number;
}

export interface EvidenceVerifySpec {
  readonly verify: "sha256" | "set-v2";
  readonly timeoutSeconds: number;
  readonly maxMiB: number;
  readonly allowMultipleRuns?: boolean;
  readonly maxEntries?: number;
  readonly allowSensitivityOverride?: boolean;
  readonly requireChangeRequestLink?: boolean;
}

export interface ReleaseHookConfig {
  readonly command: readonly [string, ...string[]];
  readonly outputFormat: "json";
  readonly timeoutMs: number;
}

export interface RetireConfig {
  readonly requiresStoppedServices: boolean;
  readonly evidence?: EvidenceVerifySpec;
  readonly releaseHook?: ReleaseHookConfig;
  readonly preserveVolumesDefault?: boolean;
  readonly onFailure: "keep-worktree";
  readonly removeCheckoutAfter: "recheck";
  readonly reconciliationGraceSeconds?: number;
}

export interface SetupCommands {
  readonly setup: string;
  readonly allocateRetry: string;
  readonly inspectResource: string;
  readonly applyProfileAfterStop: string;
  readonly releaseRetry: string;
  readonly repair?: string;
}

export interface ProjectWorktreeConfig {
  readonly version: 1;
  readonly projectId: string;
  readonly exclude: readonly string[];
  readonly steps: readonly SetupStep[];
  readonly profile?: ProfileConfig;
  readonly retire?: RetireConfig;
  readonly commands: SetupCommands;
}

export interface SetupConfigFailure {
  readonly ok: false;
  readonly code: "WORKTREE_CONFIG";
  readonly reason: "setup-config-invalid";
  readonly detail: string;
  readonly next: string;
}

export type SetupConfigResult =
  | { readonly ok: true; readonly config: ProjectWorktreeConfig }
  | SetupConfigFailure;

export interface LoadSetupConfigOptions {
  readonly onRead?: (stat: BigIntStats, raw: Buffer) => void;
  readonly expectedUid?: number;
  readonly maxBytes?: number;
}

const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const controlChars = /[\p{Cc}]/u;
const unsafeDiagnosticChars = /[\p{Cc}\u2028\u2029]/u;
const safeIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;
const urlWithUserinfo = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*@[^\s]*/giu;

const rootKeys = new Set([
  "version",
  "projectId",
  "exclude",
  "steps",
  "profile",
  "retire",
  "commands",
]);
const commandStepKeys = new Set([
  "kind",
  "id",
  "command",
  "cwd",
  "timeoutMs",
  "retry",
  "fingerprint",
  "phase",
]);
const copyStepKeys = new Set(["kind", "id", "from", "paths", "existing", "missing", "exclude"]);
const mergeStepKeys = new Set([
  "kind",
  "id",
  "from",
  "sourceDir",
  "targetDir",
  "missing",
  "fileMode",
  "dirMode",
  "symlinks",
  "exclude",
]);
const retryKeys = new Set(["onTokens", "onAnyNonZero", "withoutArgs", "replaceArgs", "maxRetries"]);
const fingerprintKeys = new Set(["inputs", "toolchainCommands", "installedPaths"]);
const profileKeys = new Set([
  "allocate",
  "projectId",
  "slotCount",
  "ports",
  "sharedReservedSlots",
  "cachePath",
  "command",
  "timeoutMs",
]);
const portKeys = new Set(["name", "base", "stride"]);
const retireKeys = new Set([
  "requiresStoppedServices",
  "evidence",
  "releaseHook",
  "preserveVolumesDefault",
  "onFailure",
  "removeCheckoutAfter",
  "reconciliationGraceSeconds",
]);
const evidenceKeys = new Set([
  "verify",
  "timeoutSeconds",
  "maxMiB",
  "allowMultipleRuns",
  "maxEntries",
  "allowSensitivityOverride",
  "requireChangeRequestLink",
]);
const releaseHookKeys = new Set(["command", "outputFormat", "timeoutMs"]);
const commandLabels = [
  "setup",
  "allocateRetry",
  "inspectResource",
  "applyProfileAfterStop",
  "releaseRetry",
] as const;
const commandsKeys = new Set<string>([
  "setup",
  "allocateRetry",
  "inspectResource",
  "applyProfileAfterStop",
  "releaseRetry",
  "repair",
]);

export function sanitizeDiagnostic(value: string): string {
  const withoutVt = stripVTControlCharacters(value).replace(/[\r\n\p{Cc}]+/gu, " ");
  const redacted = hasUserinfo(withoutVt)
    ? withoutVt.replace(urlWithUserinfo, "<redacted-url>")
    : withoutVt;
  return hasUserinfo(redacted) ? "<redacted>" : redacted.trim();
}

function safeQuotedConfigPath(configPath?: string): string | null {
  if (
    configPath === undefined ||
    configPath === "" ||
    unsafeDiagnosticChars.test(configPath) ||
    hasUserinfo(configPath) ||
    sanitizeDiagnostic(configPath) !== configPath
  ) {
    return null;
  }
  return shellQuote(configPath);
}

function configNext(configPath?: string): string {
  if (configPath !== undefined && configPath !== "" && !unsafeDiagnosticChars.test(configPath)) {
    return (
      "Fix the worktree setup config at " +
      shellQuote(sanitizeDiagnostic(configPath)) +
      " and re-run swarmready worktree setup --config " +
      shellQuote(sanitizeDiagnostic(configPath)) +
      "."
    );
  }
  return "Fix the worktree setup config JSON and re-run swarmready worktree setup --config <file>.";
}

function fail(detail: string, configPath?: string): SetupConfigFailure {
  return {
    ok: false,
    code: "WORKTREE_CONFIG",
    reason: "setup-config-invalid",
    detail: sanitizeDiagnostic(detail),
    next: configNext(configPath),
  };
}

class ValidationError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function checkPlainObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ValidationError(where + " must be a JSON object.");
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new ValidationError(where + " must be a plain object.");
  for (const key of Object.getOwnPropertyNames(value)) {
    if (forbiddenObjectKeys.has(key))
      throw new ValidationError(where + " contains forbidden key " + key + ".");
  }
  return value as Record<string, unknown>;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  where: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key))
      throw new ValidationError(where + " contains unknown key " + sanitizeDiagnostic(key) + ".");
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !controlChars.test(value);
}

function requirePositiveInt(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new ValidationError(where + " must be a positive integer.");
  return value;
}

function requireNonNegativeInt(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ValidationError(where + " must be a non-negative integer.");
  return value;
}

export function validateSafeRelativePath(path: string, allowDot = false): boolean {
  if (path === "" || path.includes("\0") || path.includes("\\") || controlChars.test(path))
    return false;
  if (allowDot && path === ".") return true;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  const segments = path.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || seg === ".git") return false;
  }
  return true;
}

export function validateExcludePattern(pattern: string): boolean {
  if (pattern === "" || pattern.includes("\0") || controlChars.test(pattern)) return false;
  if (pattern.startsWith("/") || pattern.endsWith("/")) return false;
  const segments = pattern.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

// Match a repo-relative path against an exclusion entry (exact, glob via *,
// or inside a literal/glob directory prefix).
export function matchesExclude(relPath: string, excludes: readonly string[]): boolean {
  for (const ex of excludes) {
    if (relPath === ex || matches(ex, relPath)) return true;
    if (!ex.includes("*") && relPath.startsWith(ex + "/")) return true;
    if (ex.includes("*")) {
      const parts = relPath.split("/");
      let prefix = "";
      for (const part of parts) {
        prefix = prefix === "" ? part : prefix + "/" + part;
        if (matches(ex, prefix)) return true;
      }
    }
  }
  return false;
}

// Return the first exclude entry that conflicts with a copy/merge path.
// For copy steps, an exclude strictly inside the copy path also conflicts.
// For merge steps, a strictly nested exclude is a prune rule and is allowed.
export function excludeOverlapsPath(
  relPath: string,
  excludes: readonly string[],
  mode: "copy" | "merge",
): string | undefined {
  for (const ex of excludes) {
    if (relPath === ex || matches(ex, relPath)) return ex;
    if (!ex.includes("*") && relPath.startsWith(ex + "/")) return ex;
    if (ex.includes("*")) {
      const parts = relPath.split("/");
      let prefix = "";
      for (const part of parts) {
        prefix = prefix === "" ? part : prefix + "/" + part;
        if (matches(ex, prefix)) return ex;
      }
    }
    if (mode === "copy" && ex.startsWith(relPath + "/")) return ex;
  }
  return undefined;
}

function parseSafePath(value: unknown, where: string, allowDot = false): string {
  if (typeof value !== "string" || !validateSafeRelativePath(value, allowDot))
    throw new ValidationError(
      where +
        " must be a safe repo-relative POSIX path without leading /, .., .git, or control characters.",
    );
  return value;
}

function parseSafePathArray(value: unknown, where: string, requireNonEmpty: boolean): string[] {
  if (!Array.isArray(value) || (requireNonEmpty && value.length === 0))
    throw new ValidationError(
      where + (requireNonEmpty ? " must be a non-empty array of paths." : " must be an array."),
    );
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    out.push(parseSafePath(value[i], where + "[" + String(i) + "]"));
  }
  return out;
}

function parseExcludeArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) throw new ValidationError(where + " must be an array of patterns.");
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item !== "string" || !validateExcludePattern(item))
      throw new ValidationError(
        where +
          "[" +
          String(i) +
          "] must be a safe relative exclusion pattern without leading /, .., or control characters.",
      );
    out.push(item);
  }
  return out;
}

function parseArgv(value: unknown, where: string): readonly [string, ...string[]] {
  if (!Array.isArray(value) || value.length === 0)
    throw new ValidationError(where + " must be a non-empty argv array.");
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (!isNonEmptySafeString(item))
      throw new ValidationError(where + "[" + String(i) + "] must be a non-empty safe string.");
    out.push(item);
  }
  return out as unknown as readonly [string, ...string[]];
}

function parseStringArray(value: unknown, where: string, requireNonEmpty: boolean): string[] {
  if (!Array.isArray(value) || (requireNonEmpty && value.length === 0))
    throw new ValidationError(
      where + (requireNonEmpty ? " must be a non-empty array of strings." : " must be an array."),
    );
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (!isNonEmptySafeString(item))
      throw new ValidationError(where + "[" + String(i) + "] must be a non-empty safe string.");
    out.push(item);
  }
  return out;
}

function parseRetryPolicy(value: unknown, where: string): RetryPolicy {
  const obj = checkPlainObject(value, where);
  checkAllowedKeys(obj, retryKeys, where);
  const maxRetries = ownProp(obj, "maxRetries");
  if (maxRetries !== 1) throw new ValidationError(where + ".maxRetries must be 1.");
  const rawTokens = ownProp(obj, "onTokens");
  const rawAny = ownProp(obj, "onAnyNonZero");
  if (rawTokens !== undefined && rawAny !== undefined)
    throw new ValidationError(where + ".onTokens and onAnyNonZero are mutually exclusive.");
  if (rawTokens === undefined && rawAny !== true)
    throw new ValidationError(
      where + " must explicitly set either onTokens or onAnyNonZero: true.",
    );
  if (rawAny !== undefined && rawAny !== true)
    throw new ValidationError(where + ".onAnyNonZero must be true when present.");
  const onTokens =
    rawTokens === undefined ? undefined : parseStringArray(rawTokens, where + ".onTokens", true);
  const rawWithout = ownProp(obj, "withoutArgs");
  const withoutArgs =
    rawWithout === undefined
      ? undefined
      : parseStringArray(rawWithout, where + ".withoutArgs", true);
  const rawReplace = ownProp(obj, "replaceArgs");
  const replaceArgs =
    rawReplace === undefined
      ? undefined
      : parseStringArray(rawReplace, where + ".replaceArgs", true);
  return {
    ...(onTokens !== undefined ? { onTokens } : {}),
    ...(rawAny === true ? { onAnyNonZero: true as const } : {}),
    ...(withoutArgs !== undefined ? { withoutArgs } : {}),
    ...(replaceArgs !== undefined ? { replaceArgs } : {}),
    maxRetries: 1,
  };
}

function parseFingerprint(value: unknown, where: string): InstallFingerprintSpec {
  const obj = checkPlainObject(value, where);
  checkAllowedKeys(obj, fingerprintKeys, where);
  const inputs = parseSafePathArray(ownProp(obj, "inputs"), where + ".inputs", true);
  const rawToolchains = ownProp(obj, "toolchainCommands");
  if (!Array.isArray(rawToolchains))
    throw new ValidationError(where + ".toolchainCommands must be an array of argv arrays.");
  const toolchainCommands: (readonly [string, ...string[]])[] = [];
  for (let i = 0; i < rawToolchains.length; i++) {
    toolchainCommands.push(
      parseArgv(rawToolchains[i], where + ".toolchainCommands[" + String(i) + "]"),
    );
  }
  const installedPaths = parseSafePathArray(
    ownProp(obj, "installedPaths"),
    where + ".installedPaths",
    true,
  );
  return { inputs, toolchainCommands, installedPaths };
}

function parseStepId(value: unknown, where: string, seen: Set<string>): string {
  if (typeof value !== "string" || !safeIdPattern.test(value))
    throw new ValidationError(where + " must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.");
  if (seen.has(value)) throw new ValidationError(where + " duplicates step id " + value + ".");
  seen.add(value);
  return value;
}

function parseMissingPolicy(value: unknown, where: string): MissingPolicy {
  if (value !== "fail" && value !== "skip")
    throw new ValidationError(where + ' must explicitly be "fail" or "skip" (no default).');
  return value;
}

function parseExistingPolicy(value: unknown, where: string): ExistingPolicy {
  if (value !== "preserve" && value !== "overwrite")
    throw new ValidationError(
      where + ' must explicitly be "preserve" or "overwrite" (no default).',
    );
  return value;
}

function parseStep(
  value: unknown,
  index: number,
  globalExclude: readonly string[],
  seenIds: Set<string>,
): SetupStep {
  const where = "steps[" + String(index) + "]";
  const obj = checkPlainObject(value, where);
  const kind = ownProp(obj, "kind");
  if (kind === "command") {
    checkAllowedKeys(obj, commandStepKeys, where);
    const id = parseStepId(ownProp(obj, "id"), where + ".id", seenIds);
    const command = parseArgv(ownProp(obj, "command"), where + ".command");
    const rawCwd = ownProp(obj, "cwd");
    const cwd = rawCwd === undefined ? undefined : parseSafePath(rawCwd, where + ".cwd", true);
    const timeoutMs = requirePositiveInt(ownProp(obj, "timeoutMs"), where + ".timeoutMs");
    const phase = ownProp(obj, "phase");
    if (phase !== "install" && phase !== "post-install")
      throw new ValidationError(where + '.phase must be "install" or "post-install".');
    const rawRetry = ownProp(obj, "retry");
    const retry = rawRetry === undefined ? undefined : parseRetryPolicy(rawRetry, where + ".retry");
    const rawFp = ownProp(obj, "fingerprint");
    const fingerprint =
      rawFp === undefined ? undefined : parseFingerprint(rawFp, where + ".fingerprint");
    return {
      kind: "command",
      id,
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      timeoutMs,
      ...(retry !== undefined ? { retry } : {}),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      phase,
    };
  }
  if (kind === "copy") {
    checkAllowedKeys(obj, copyStepKeys, where);
    const id = parseStepId(ownProp(obj, "id"), where + ".id", seenIds);
    if (ownProp(obj, "from") !== "primary")
      throw new ValidationError(where + '.from must be "primary".');
    const paths = parseSafePathArray(ownProp(obj, "paths"), where + ".paths", true);
    const existing = parseExistingPolicy(ownProp(obj, "existing"), where + ".existing");
    const missing = parseMissingPolicy(ownProp(obj, "missing"), where + ".missing");
    const rawExclude = ownProp(obj, "exclude");
    const exclude =
      rawExclude === undefined ? undefined : parseExcludeArray(rawExclude, where + ".exclude");
    const effective = exclude === undefined ? globalExclude : [...globalExclude, ...exclude];
    for (let i = 0; i < paths.length; i++) {
      const p = paths[i] as string;
      const conflict = excludeOverlapsPath(p, effective, "copy");
      if (conflict !== undefined)
        throw new ValidationError(
          where +
            ".paths[" +
            String(i) +
            "] (" +
            p +
            ") overlaps excluded pattern " +
            conflict +
            ".",
        );
    }
    return {
      kind: "copy",
      id,
      from: "primary",
      paths,
      existing,
      missing,
      ...(exclude !== undefined ? { exclude } : {}),
    };
  }
  if (kind === "merge") {
    checkAllowedKeys(obj, mergeStepKeys, where);
    const id = parseStepId(ownProp(obj, "id"), where + ".id", seenIds);
    if (ownProp(obj, "from") !== "primary")
      throw new ValidationError(where + '.from must be "primary".');
    const sourceDir = parseSafePath(ownProp(obj, "sourceDir"), where + ".sourceDir");
    const targetDir = parseSafePath(ownProp(obj, "targetDir"), where + ".targetDir");
    const missing = parseMissingPolicy(ownProp(obj, "missing"), where + ".missing");
    const fileMode = ownProp(obj, "fileMode");
    if (fileMode !== 0o600 && fileMode !== 0o400)
      throw new ValidationError(where + ".fileMode must be 0o600 (384) or 0o400 (256).");
    const dirMode = ownProp(obj, "dirMode");
    if (dirMode !== 0o700 && dirMode !== 0o500)
      throw new ValidationError(where + ".dirMode must be 0o700 (448) or 0o500 (320).");
    if (ownProp(obj, "symlinks") !== "preserve")
      throw new ValidationError(where + '.symlinks must be "preserve".');
    const rawExclude = ownProp(obj, "exclude");
    const exclude =
      rawExclude === undefined ? undefined : parseExcludeArray(rawExclude, where + ".exclude");
    const effective = exclude === undefined ? globalExclude : [...globalExclude, ...exclude];
    const sourceConflict = excludeOverlapsPath(sourceDir, effective, "merge");
    if (sourceConflict !== undefined)
      throw new ValidationError(
        where + ".sourceDir (" + sourceDir + ") overlaps excluded pattern " + sourceConflict + ".",
      );
    const targetConflict = excludeOverlapsPath(targetDir, effective, "merge");
    if (targetConflict !== undefined)
      throw new ValidationError(
        where + ".targetDir (" + targetDir + ") overlaps excluded pattern " + targetConflict + ".",
      );
    return {
      kind: "merge",
      id,
      from: "primary",
      sourceDir,
      targetDir,
      missing,
      fileMode,
      dirMode,
      symlinks: "preserve",
      ...(exclude !== undefined ? { exclude } : {}),
    };
  }
  throw new ValidationError(where + '.kind must be "command", "copy", or "merge".');
}

function parseProfile(value: unknown, where: string, configProjectId: string): ProfileConfig {
  const obj = checkPlainObject(value, where);
  checkAllowedKeys(obj, profileKeys, where);
  if (ownProp(obj, "allocate") !== "on-demand")
    throw new ValidationError(where + '.allocate must be "on-demand".');
  const projectId = ownProp(obj, "projectId");
  if (typeof projectId !== "string" || !safeIdPattern.test(projectId))
    throw new ValidationError(where + ".projectId must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.");
  if (projectId !== configProjectId)
    throw new ValidationError(
      where +
        ".projectId (" +
        projectId +
        ") must match config.projectId (" +
        configProjectId +
        ").",
    );
  const slotCount = requirePositiveInt(ownProp(obj, "slotCount"), where + ".slotCount");
  const rawPorts = ownProp(obj, "ports");
  if (!Array.isArray(rawPorts) || rawPorts.length === 0)
    throw new ValidationError(where + ".ports must be a non-empty array.");
  const ports: ProfilePortSpec[] = [];
  const seenPortNames = new Set<string>();
  const assignedPorts = new Map<number, { name: string; slot: number }>();
  for (let i = 0; i < rawPorts.length; i++) {
    const pWhere = where + ".ports[" + String(i) + "]";
    const pObj = checkPlainObject(rawPorts[i], pWhere);
    checkAllowedKeys(pObj, portKeys, pWhere);
    const name = ownProp(pObj, "name");
    if (typeof name !== "string" || !safeIdPattern.test(name))
      throw new ValidationError(pWhere + ".name must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.");
    if (seenPortNames.has(name))
      throw new ValidationError(pWhere + ".name duplicates port " + name + ".");
    seenPortNames.add(name);
    const base = requirePositiveInt(ownProp(pObj, "base"), pWhere + ".base");
    const rawStride = ownProp(pObj, "stride");
    const stride =
      rawStride === undefined ? undefined : requirePositiveInt(rawStride, pWhere + ".stride");
    const step = stride ?? 1;
    const end = base + (slotCount - 1) * step;
    if (end > 65535)
      throw new ValidationError(
        `${pWhere} assigns port ${end} to slot ${slotCount - 1}. Set base, stride, or slotCount so all ports are in 1..65535.`,
      );
    for (let slot = 0; slot < slotCount; slot++) {
      const port = base + slot * step;
      const previous = assignedPorts.get(port);
      if (previous !== undefined)
        throw new ValidationError(
          `${pWhere} (${name}, slot ${slot}) overlaps ${previous.name} (slot ${previous.slot}) at port ${port}. Set base or stride to give each service and slot a unique port.`,
        );
      assignedPorts.set(port, { name, slot });
    }
    ports.push({ name, base, ...(stride !== undefined ? { stride } : {}) });
  }
  const rawReserved = ownProp(obj, "sharedReservedSlots");
  let sharedReservedSlots: number[] | undefined;
  if (rawReserved !== undefined) {
    if (!Array.isArray(rawReserved))
      throw new ValidationError(where + ".sharedReservedSlots must be an array of integers.");
    sharedReservedSlots = [];
    for (let i = 0; i < rawReserved.length; i++) {
      const slot = requireNonNegativeInt(
        rawReserved[i],
        where + ".sharedReservedSlots[" + String(i) + "]",
      );
      if (slot >= slotCount)
        throw new ValidationError(
          where + ".sharedReservedSlots[" + String(i) + "] must be < slotCount.",
        );
      sharedReservedSlots.push(slot);
    }
  }
  const cachePath = parseSafePath(ownProp(obj, "cachePath"), where + ".cachePath");
  const rawCommand = ownProp(obj, "command");
  const command = rawCommand === undefined ? undefined : parseArgv(rawCommand, where + ".command");
  const rawTimeout = ownProp(obj, "timeoutMs");
  const timeoutMs =
    rawTimeout === undefined ? undefined : requirePositiveInt(rawTimeout, where + ".timeoutMs");
  return {
    allocate: "on-demand",
    projectId,
    slotCount,
    ports,
    ...(sharedReservedSlots !== undefined ? { sharedReservedSlots } : {}),
    cachePath,
    ...(command !== undefined ? { command } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function parseRetire(value: unknown, where: string): RetireConfig {
  const obj = checkPlainObject(value, where);
  checkAllowedKeys(obj, retireKeys, where);
  const requiresStoppedServices = ownProp(obj, "requiresStoppedServices");
  if (typeof requiresStoppedServices !== "boolean")
    throw new ValidationError(where + ".requiresStoppedServices must be a boolean.");
  let evidence: EvidenceVerifySpec | undefined;
  const rawEvidence = ownProp(obj, "evidence");
  if (rawEvidence !== undefined) {
    const eWhere = where + ".evidence";
    const eObj = checkPlainObject(rawEvidence, eWhere);
    checkAllowedKeys(eObj, evidenceKeys, eWhere);
    const verify = ownProp(eObj, "verify");
    if (verify !== "sha256" && verify !== "set-v2")
      throw new ValidationError(eWhere + '.verify must be "sha256" or "set-v2".');
    const timeoutSeconds = requirePositiveInt(
      ownProp(eObj, "timeoutSeconds"),
      eWhere + ".timeoutSeconds",
    );
    const maxMiB = requirePositiveInt(ownProp(eObj, "maxMiB"), eWhere + ".maxMiB");
    if (!Number.isSafeInteger(maxMiB * 1024 * 1024))
      throw new ValidationError(eWhere + ".maxMiB exceeds the maximum safe byte size.");
    const rawAllowMultiple = ownProp(eObj, "allowMultipleRuns");
    const rawMaxEntries = ownProp(eObj, "maxEntries");
    const rawAllowOverride = ownProp(eObj, "allowSensitivityOverride");
    const rawRequireCr = ownProp(eObj, "requireChangeRequestLink");
    if (verify !== "set-v2") {
      for (const [key, val] of [
        ["allowMultipleRuns", rawAllowMultiple],
        ["maxEntries", rawMaxEntries],
        ["allowSensitivityOverride", rawAllowOverride],
        ["requireChangeRequestLink", rawRequireCr],
      ] as const) {
        if (val !== undefined)
          throw new ValidationError(eWhere + "." + key + ' requires verify: "set-v2".');
      }
    }
    if (rawAllowMultiple !== undefined && typeof rawAllowMultiple !== "boolean")
      throw new ValidationError(eWhere + ".allowMultipleRuns must be a boolean.");
    const maxEntries =
      rawMaxEntries === undefined
        ? undefined
        : requirePositiveInt(rawMaxEntries, eWhere + ".maxEntries");
    if (rawAllowOverride !== undefined && typeof rawAllowOverride !== "boolean")
      throw new ValidationError(eWhere + ".allowSensitivityOverride must be a boolean.");
    if (rawRequireCr !== undefined && typeof rawRequireCr !== "boolean")
      throw new ValidationError(eWhere + ".requireChangeRequestLink must be a boolean.");
    evidence = {
      verify,
      timeoutSeconds,
      maxMiB,
      ...(rawAllowMultiple !== undefined ? { allowMultipleRuns: rawAllowMultiple } : {}),
      ...(maxEntries !== undefined ? { maxEntries } : {}),
      ...(rawAllowOverride !== undefined ? { allowSensitivityOverride: rawAllowOverride } : {}),
      ...(rawRequireCr !== undefined ? { requireChangeRequestLink: rawRequireCr } : {}),
    };
  }
  let releaseHook: ReleaseHookConfig | undefined;
  const rawHook = ownProp(obj, "releaseHook");
  if (rawHook !== undefined) {
    const hWhere = where + ".releaseHook";
    const hObj = checkPlainObject(rawHook, hWhere);
    checkAllowedKeys(hObj, releaseHookKeys, hWhere);
    const command = parseArgv(ownProp(hObj, "command"), hWhere + ".command");
    if (ownProp(hObj, "outputFormat") !== "json")
      throw new ValidationError(hWhere + '.outputFormat must be "json".');
    const timeoutMs = requirePositiveInt(ownProp(hObj, "timeoutMs"), hWhere + ".timeoutMs");
    releaseHook = { command, outputFormat: "json", timeoutMs };
  }
  const rawPreserve = ownProp(obj, "preserveVolumesDefault");
  if (rawPreserve !== undefined && typeof rawPreserve !== "boolean")
    throw new ValidationError(where + ".preserveVolumesDefault must be a boolean.");
  if (ownProp(obj, "onFailure") !== "keep-worktree")
    throw new ValidationError(where + '.onFailure must be "keep-worktree".');
  if (ownProp(obj, "removeCheckoutAfter") !== "recheck")
    throw new ValidationError(where + '.removeCheckoutAfter must be "recheck".');
  const rawGrace = ownProp(obj, "reconciliationGraceSeconds");
  const reconciliationGraceSeconds =
    rawGrace === undefined
      ? undefined
      : requireNonNegativeInt(rawGrace, where + ".reconciliationGraceSeconds");
  return {
    requiresStoppedServices,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(releaseHook !== undefined ? { releaseHook } : {}),
    ...(rawPreserve !== undefined ? { preserveVolumesDefault: rawPreserve } : {}),
    onFailure: "keep-worktree",
    removeCheckoutAfter: "recheck",
    ...(reconciliationGraceSeconds !== undefined ? { reconciliationGraceSeconds } : {}),
  };
}

function validateCommandString(raw: unknown, where: string): string {
  if (!isNonEmptySafeString(raw) || raw.trim().length === 0)
    throw new ValidationError(where + " must be a non-empty safe string.");
  if (raw.length > setupCommandMaxLength)
    throw new ValidationError(
      where + " must not exceed " + String(setupCommandMaxLength) + " characters.",
    );
  if (hasUserinfo(raw)) throw new ValidationError(where + " must not contain URL userinfo.");
  return raw;
}

function parseCommands(value: unknown, where: string): SetupCommands {
  const obj = checkPlainObject(value, where);
  checkAllowedKeys(obj, commandsKeys, where);
  const out = Object.create(null) as Record<string, string>;
  for (const label of commandLabels) {
    out[label] = validateCommandString(ownProp(obj, label), where + "." + label);
  }
  const rawRepair = ownProp(obj, "repair");
  const repair =
    rawRepair === undefined ? undefined : validateCommandString(rawRepair, where + ".repair");
  return {
    setup: out.setup as string,
    allocateRetry: out.allocateRetry as string,
    inspectResource: out.inspectResource as string,
    applyProfileAfterStop: out.applyProfileAfterStop as string,
    releaseRetry: out.releaseRetry as string,
    ...(repair !== undefined ? { repair } : {}),
  };
}

export function parseSetupConfig(
  input: unknown,
  options: { readonly configPath?: string } = {},
): SetupConfigResult {
  try {
    const obj = checkPlainObject(input, "config");
    checkAllowedKeys(obj, rootKeys, "config");
    if (ownProp(obj, "version") !== setupConfigVersion)
      throw new ValidationError("config.version must be 1.");
    const projectId = ownProp(obj, "projectId");
    if (typeof projectId !== "string" || !safeIdPattern.test(projectId))
      throw new ValidationError("config.projectId must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.");
    const exclude = parseExcludeArray(ownProp(obj, "exclude"), "config.exclude");
    const rawSteps = ownProp(obj, "steps");
    if (!Array.isArray(rawSteps)) throw new ValidationError("config.steps must be an array.");
    const seenIds = new Set<string>();
    const steps: SetupStep[] = [];
    for (let i = 0; i < rawSteps.length; i++) {
      steps.push(parseStep(rawSteps[i], i, exclude, seenIds));
    }
    const rawProfile = ownProp(obj, "profile");
    const profile =
      rawProfile === undefined ? undefined : parseProfile(rawProfile, "config.profile", projectId);
    const rawRetire = ownProp(obj, "retire");
    const retire = rawRetire === undefined ? undefined : parseRetire(rawRetire, "config.retire");
    const commands = parseCommands(ownProp(obj, "commands"), "config.commands");
    return {
      ok: true,
      config: {
        version: 1,
        projectId,
        exclude,
        steps,
        ...(profile !== undefined ? { profile } : {}),
        ...(retire !== undefined ? { retire } : {}),
        commands,
      },
    };
  } catch (error) {
    if (error instanceof ValidationError) return fail(error.message, options.configPath);
    return fail(error instanceof Error ? error.message : String(error), options.configPath);
  }
}

export function loadSetupConfig(
  configPath: string,
  options: LoadSetupConfigOptions = {},
): SetupConfigResult {
  if (
    configPath === "" ||
    !isAbsolute(configPath) ||
    configPath.includes("\0") ||
    controlChars.test(configPath)
  ) {
    return fail("setup config path must be an absolute path without control characters.");
  }
  const maxBytes = options.maxBytes ?? setupConfigMaxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    return fail("maxBytes must be a positive integer.", configPath);
  }

  let listed: BigIntStats;
  try {
    listed = lstatSync(configPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return fail("cannot inspect setup config (" + code + ").", configPath);
  }

  if (listed.isSymbolicLink() || !listed.isFile()) {
    return fail(
      "setup config must be a regular file (not a symlink, directory, or FIFO).",
      configPath,
    );
  }

  const rawUid = options.expectedUid ?? currentUid();
  if (rawUid === undefined) {
    return fail("cannot determine effective uid to verify setup config ownership.", configPath);
  }
  const uid = BigInt(rawUid);
  if (listed.uid !== uid) {
    return fail("setup config must be owned by the current user.", configPath);
  }
  if ((listed.mode & 0o022n) !== 0n) {
    const mode = (listed.mode & 0o777n).toString(8).padStart(4, "0");
    const target = safeQuotedConfigPath(configPath);
    const remedy =
      target === null
        ? "Run chmod 0600 <path> or chmod go-w <path> on the file passed to --config."
        : "Run chmod 0600 " + target + " or chmod go-w " + target + ".";
    return fail(
      "setup config must not be group-writable or world-writable (mode " +
        mode +
        "; under a umask such as 0002, Git checks out regular non-executable files as 0664). " +
        remedy,
      configPath,
    );
  }
  if (listed.size > BigInt(maxBytes)) {
    return fail("setup config exceeds " + String(maxBytes) + " bytes.", configPath);
  }

  let fd: number;
  try {
    fd = openSync(
      configPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | linuxCloseOnExec,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return fail("cannot open setup config (" + code + ").", configPath);
  }

  let raw: Buffer;
  try {
    let opened: BigIntStats;
    try {
      opened = fstatSync(fd, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      return fail("cannot stat opened setup config (" + code + ").", configPath);
    }
    if (
      !opened.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.uid !== uid ||
      (opened.mode & 0o022n) !== 0n ||
      opened.nlink !== 1n ||
      opened.size > BigInt(maxBytes)
    ) {
      return fail("setup config identity or safety check failed.", configPath);
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > maxBytes) {
        return fail("setup config exceeds " + String(maxBytes) + " bytes.", configPath);
      }
    }
    raw = buf.subarray(0, len);
    options.onRead?.(opened, raw);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return fail("failed reading setup config (" + code + ").", configPath);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors during read cleanup.
    }
  }

  let decoded: string;
  try {
    decoded = utf8.decode(raw);
  } catch {
    return fail("setup config contains invalid UTF-8.", configPath);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return fail("setup config contains malformed JSON.", configPath);
  }

  return parseSetupConfig(parsed, { configPath });
}
