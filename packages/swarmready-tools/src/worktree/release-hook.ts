import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import {
  inspectionPath,
  nodeProgram,
  programPath,
  resolveProgram,
  type ResolvedProgram,
} from "./git-program.ts";
import { outside } from "./git.ts";
import { closeOnExec, currentUid, isTmpPath } from "./lock-dir.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import {
  computeCheckoutId,
  isRecordOwnedByCheckout,
  isValidAbsolutePath,
  normalizeAbsolutePath,
  resolveCheckoutIdentity,
  validateResourceOwnerRecord,
  type CheckoutIdentity,
  type ResolvedCheckoutIdentity,
  type ResourceOwnerRecord,
} from "./resource-registry.ts";
import { sanitizeDiagnostic, type ReleaseHookConfig, type SetupCommands } from "./setup-config.ts";
import { requireTmpfs, superviseProcess } from "./supervise-process.ts";

export interface ReleaseStep {
  readonly id: string;
  readonly ownerTarget?: string;
  readonly poolKey?: string;
  readonly preserveByPolicy?: boolean;
  readonly program?: ResolvedProgram;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stepTimeoutMs?: number;
}

export interface ClosePlan {
  readonly ownerTarget: string;
  readonly steps: readonly ReleaseStep[];
}

export type StepReceiptStatus = "completed" | "blocked" | "preserved by policy";

export interface StepReceipt {
  readonly id: string;
  readonly status: StepReceiptStatus;
  readonly updatedAt: string;
  readonly detail?: string;
}

// Bind each step's resolved program path (not the empty opaque brand `{}`) into
// the close-plan hash so swapping `step.program` always invalidates the digest.
export function serializeClosePlan(plan: ClosePlan): string {
  return JSON.stringify({
    ownerTarget: plan.ownerTarget,
    steps: plan.steps.map((step) => ({
      ...step,
      ...(step.program === undefined ? {} : { program: programPath(step.program) }),
    })),
  });
}

export function computeClosePlanSha256(plan: ClosePlan): string {
  return createHash("sha256").update(serializeClosePlan(plan)).digest("hex");
}

export const releaseHookSchemaVersion = 1 as const;
export const releaseHookMaxOutputBytes = 65536;
export const releaseHookMaxDetailLength = 512;

const linuxCloseOnExec = process.platform === "linux" ? closeOnExec : 0;
const dirOpenFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | linuxCloseOnExec;
const requestFileWriteFlags =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW |
  linuxCloseOnExec;
const maxDisplayedRemainingSteps = 10;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const controlChars = /[\p{Cc}]/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const forbiddenObjectKeys = new Set(["__proto__", "constructor", "prototype"]);
const allowedOutputKeys = new Set([
  "schema",
  "planSha256",
  "status",
  "steps",
  "remainingStepIds",
  "retryable",
]);
const allowedStepKeys = new Set(["id", "status", "detail"]);
const validHookStatuses = new Set<ReleaseHookStatus>([
  "released",
  "preserved-by-policy",
  "retryable-failure",
]);
const validStepStatuses = new Set<StepReceiptStatus>([
  "completed",
  "blocked",
  "preserved by policy",
]);

// Shared between releaseHookCommandLauncher and deterministic N5 tests so any
// regression in peer selection breaks the test directly.
export const releaseHookPeerCleanupSource = [
  "const readProcStat = (pid) => {",
  "  try {",
  '    const raw = fs.readFileSync("/proc/" + pid + "/stat", "latin1");',
  '    const end = raw.lastIndexOf(")");',
  "    if (end < 0) return null;",
  '    const fields = raw.slice(end + 2).split(" ");',
  "    const state = fields[0];",
  "    const pgrp = Number(fields[2]);",
  '    return typeof state === "string" && state.length === 1 && Number.isInteger(pgrp) ? { state, pgrp } : null;',
  "  } catch {",
  "    return null;",
  "  }",
  "};",
  "const killGroupPeers = () => {",
  '  if (process.platform !== "linux") return false;',
  '  const selfStat = readProcStat("self");',
  "  if (selfStat === null || selfStat.pgrp <= 1) return false;",
  "  const myPgrp = selfStat.pgrp;",
  "  let found = false;",
  "  let entries;",
  "  try {",
  '    entries = fs.readdirSync("/proc");',
  "  } catch {",
  "    return false;",
  "  }",
  "  for (const name of entries) {",
  "    if (!/^[0-9]+$/u.test(name)) continue;",
  "    const pid = Number(name);",
  "    if (pid <= 1 || pid === process.pid || pid === process.ppid) continue;",
  "    const peer = readProcStat(name);",
  '    if (peer === null || peer.state === "Z" || peer.pgrp !== myPgrp) continue;',
  "    found = true;",
  "    try {",
  '      process.kill(pid, "SIGKILL");',
  "    } catch {}",
  "  }",
  "  return found;",
  "};",
].join("\n");

// Constant Node.js launcher that enforces umask 077, verifies /proc/self/fd and
// /proc/self/fdinfo are backed by procfs on Linux, closes all inherited
// non-CLOEXEC FDs >= 3 (preserving SWARMREADY_WITNESS_LOCK if active) while
// stripping SWARMREADY_WITNESS_LOCK from the child environment, chdirs into the
// target cwd, validates env assignments without shell or eval, streams stdin to
// the resolved hook command, caps stdout capture at 64 KiB + 1 bytes, ignores
// stderr so secrets never leak, and forwards termination signals.
const releaseHookCommandLauncher = [
  'const fs = require("node:fs");',
  'const cp = require("node:child_process");',
  'const os = require("node:os");',
  "process.umask(0o077);",
  'const keep = process.env.SWARMREADY_WITNESS_LOCK || "";',
  "delete process.env.SWARMREADY_WITNESS_LOCK;",
  'if (process.platform === "linux") {',
  "  let mountinfo;",
  "  try {",
  '    mountinfo = fs.readFileSync("/proc/self/mountinfo", "latin1");',
  "  } catch {",
  "    process.exit(1);",
  "  }",
  "  const decodeOctal = (s) => s.replace(/\\\\([0-7]{3})/gu, (_, o) => String.fromCharCode(Number.parseInt(o, 8)));",
  "  const under = (p, b) => b === '/' || (p.startsWith(b) && (p.length === b.length || p[b.length] === '/'));",
  "  const mounts = [];",
  "  const byId = new Map();",
  '  for (const line of mountinfo.split("\\n")) {',
  "    if (!line) continue;",
  '    const parts = line.split(" ");',
  '    const dash = parts.indexOf("-", 6);',
  "    if (dash < 6 || parts.length !== dash + 4) process.exit(1);",
  "    const id = parts[0];",
  "    const parent = parts[1];",
  "    const point = decodeOctal(parts[4] || '');",
  "    const type = parts[dash + 1] || '';",
  "    if (!id || !parent || !point.startsWith('/') || !type || byId.has(id)) process.exit(1);",
  "    const entry = { id, parent, point, type };",
  "    mounts.push(entry);",
  "    byId.set(id, entry);",
  "  }",
  "  if (mounts.length === 0) process.exit(1);",
  "  const children = new Map();",
  "  const roots = [];",
  "  for (const m of mounts) {",
  "    const p = m.parent === m.id ? undefined : byId.get(m.parent);",
  "    if (!p) roots.push(m);",
  "    else if (under(m.point, p.point)) {",
  "      const list = children.get(m.parent);",
  "      if (list) list.push(m); else children.set(m.parent, [m]);",
  "    }",
  "  }",
  "  const pick = (list, target, deepest) => {",
  "    let best = [];",
  "    for (const m of list) {",
  "      if (!under(target, m.point)) continue;",
  "      const diff = best[0] === undefined ? 0 : m.point.length - best[0].point.length;",
  "      if (best[0] === undefined || (deepest ? diff > 0 : diff < 0)) best = [m];",
  "      else if (diff === 0) best.push(m);",
  "    }",
  "    return best.length === 1 ? best[0] : best.length ? null : undefined;",
  "  };",
  "  const resolveMount = (target) => {",
  "    let cur = pick(roots, target, true);",
  "    for (let step = 0; cur; step++) {",
  "      if (step > mounts.length) return undefined;",
  "      const next = pick(children.get(cur.id) || [], target, false);",
  "      if (next === undefined) return cur;",
  "      cur = next;",
  "    }",
  "    return undefined;",
  "  };",
  '  for (const procPath of ["/proc/self/fd", "/proc/self/fdinfo"]) {',
  "    const m = resolveMount(procPath);",
  '    if (!m || m.type !== "proc") process.exit(1);',
  "  }",
  '  for (const name of fs.readdirSync("/proc/self/fd")) {',
  "    const fd = Number(name);",
  "    if (!Number.isInteger(fd) || fd < 3) continue;",
  "    let fdinfo;",
  "    try {",
  '      fdinfo = fs.readFileSync("/proc/self/fdinfo/" + name, "latin1");',
  "    } catch (err) {",
  '      if (err && (err.code === "ENOENT" || err.code === "EBADF")) continue;',
  "      process.exit(1);",
  "    }",
  "    const m = /^flags:\\s+([0-7]+)$/mu.exec(fdinfo);",
  "    if (!m) process.exit(1);",
  "    if ((Number.parseInt(m[1], 8) & 0o2000000) !== 0) continue;",
  "    if (keep) {",
  "      let target;",
  "      try {",
  '        target = fs.readlinkSync("/proc/self/fd/" + name);',
  "      } catch {}",
  "      if (target === keep) continue;",
  "    }",
  "    try {",
  "      fs.closeSync(fd);",
  "    } catch (err) {",
  '      if (!err || err.code !== "EBADF") process.exit(1);',
  "    }",
  "  }",
  "}",
  "const args = process.argv.slice(1);",
  "if (args.length < 4) process.exit(2);",
  "const cwd = args[0];",
  "const count = Number(args[1]);",
  "if (!Number.isSafeInteger(count) || count < 0 || args.length < 4 + count) process.exit(2);",
  "const env = Object.create(null);",
  "for (let i = 0; i < count; i++) {",
  "  const kv = args[2 + i];",
  '  const eq = kv.indexOf("=");',
  "  if (eq <= 0) process.exit(2);",
  "  const k = kv.slice(0, eq);",
  "  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k)) process.exit(2);",
  '  if (k === "SWARMREADY_WITNESS_LOCK") continue;',
  "  env[k] = kv.slice(eq + 1);",
  "}",
  "const stdinFile = args[2 + count];",
  "let reqBuf = null;",
  'if (stdinFile !== "-") {',
  "  let fd;",
  "  try {",
  '    const oFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (process.platform === "linux" ? 0o2000000 : 0);',
  "    fd = fs.openSync(stdinFile, oFlags);",
  "    const st = fs.fstatSync(fd);",
  "    if (!st.isFile() || (st.mode & 0o777) !== 0o600) process.exit(2);",
  '    if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) process.exit(2);',
  "    reqBuf = fs.readFileSync(fd);",
  "  } catch {",
  "    process.exit(2);",
  "  } finally {",
  "    if (fd !== undefined) {",
  "      try { fs.closeSync(fd); } catch {}",
  "    }",
  "    try { fs.unlinkSync(stdinFile); } catch {}",
  "  }",
  "}",
  "process.chdir(cwd);",
  "const cmd = args[3 + count];",
  "const cmdArgs = args.slice(4 + count);",
  'const child = cp.spawn(cmd, cmdArgs, { stdio: [reqBuf === null ? "inherit" : "pipe", "pipe", "ignore"], env });',
  "let stdinFailed = false;",
  "if (reqBuf !== null && child.stdin) {",
  '  child.stdin.on("error", () => {',
  "    stdinFailed = true;",
  "  });",
  "  child.stdin.end(reqBuf);",
  "}",
  "const maxCapture = 65537;",
  "let captured = 0;",
  "let overflow = false;",
  "let sentinelFlushed = false;",
  "let childExited = false;",
  "let childCode = null;",
  "let childSignal = null;",
  "let killedByOverflow = false;",
  "let overflowTimer = null;",
  "const exitStatusFor = (code, signal) => {",
  "  if (stdinFailed) return 1;",
  "  if (signal !== null) return 128 + (os.constants.signals[signal] || 1);",
  "  return code ?? 1;",
  "};",
  releaseHookPeerCleanupSource,
  "let exitingOverflow = false;",
  "const finishOverflowExit = (statusCode) => {",
  "  if (exitingOverflow) return;",
  "  exitingOverflow = true;",
  "  let tries = 0;",
  "  const step = () => {",
  "    const remaining = killGroupPeers();",
  "    if (!remaining || tries >= 25) {",
  "      process.exit(statusCode);",
  "    }",
  "    tries += 1;",
  "    setTimeout(step, 5);",
  "  };",
  "  step();",
  "};",
  "const maybeExitOverflow = () => {",
  "  if (!overflow || !sentinelFlushed || !childExited) return;",
  "  if (overflowTimer !== null) clearTimeout(overflowTimer);",
  "  if (!killedByOverflow && (stdinFailed || childCode !== 0 || childSignal !== null)) {",
  "    finishOverflowExit(exitStatusFor(childCode, childSignal));",
  "    return;",
  "  }",
  "  finishOverflowExit(0);",
  "};",
  'process.stdout.on("error", () => {',
  "  sentinelFlushed = true;",
  "  maybeExitOverflow();",
  "});",
  'child.stdout.on("data", (chunk) => {',
  "  if (overflow) return;",
  "  const rem = maxCapture - captured;",
  "  if (chunk.length >= rem) {",
  "    overflow = true;",
  "    const tail = rem > 0 ? chunk.subarray(0, rem) : Buffer.alloc(0);",
  "    captured = maxCapture;",
  "    process.stdout.write(tail, () => {",
  "      sentinelFlushed = true;",
  "      maybeExitOverflow();",
  "    });",
  "    overflowTimer = setTimeout(() => {",
  "      if (!childExited) {",
  "        killedByOverflow = true;",
  '        try { child.kill("SIGKILL"); } catch {}',
  "      }",
  "      childExited = true;",
  "      maybeExitOverflow();",
  "    }, 100);",
  "    overflowTimer.unref();",
  "    maybeExitOverflow();",
  "    return;",
  "  }",
  "  captured += chunk.length;",
  "  process.stdout.write(chunk);",
  "});",
  "const forward = (sig) => {",
  "  try {",
  "    child.kill(sig);",
  "  } catch {}",
  "};",
  'process.on("SIGTERM", forward);',
  'process.on("SIGINT", forward);',
  'child.on("error", () => {',
  "  process.exitCode = 1;",
  "});",
  'child.on("exit", (code, signal) => {',
  "  childExited = true;",
  "  childCode = code;",
  "  childSignal = signal;",
  "  if (overflow) maybeExitOverflow();",
  "});",
  'child.on("close", (code, signal) => {',
  "  if (overflow) {",
  "    childExited = true;",
  "    childCode = code;",
  "    childSignal = signal;",
  "    maybeExitOverflow();",
  "    return;",
  "  }",
  "  process.exitCode = exitStatusFor(code, signal);",
  "});",
].join("\n");

export type ReleaseHookStatus = "released" | "preserved-by-policy" | "retryable-failure";

export interface ReleaseHookStepResult {
  readonly id: string;
  readonly status: StepReceiptStatus;
  readonly detail?: string;
}

export interface ReleaseHookOutput {
  readonly schema: 1;
  readonly planSha256: string;
  readonly status: ReleaseHookStatus;
  readonly steps: readonly ReleaseHookStepResult[];
  readonly remainingStepIds: readonly string[];
  readonly retryable?: boolean;
}

export interface ReleaseHookRequest {
  readonly schema: 1;
  readonly repoCommon: string;
  readonly canonicalTarget: string;
  readonly adminDir: string;
  readonly planSha256: string;
  readonly preserveVolumes: boolean;
  readonly outstandingStepIds: readonly string[];
}

export interface ValidateReleaseHookOutputOptions {
  readonly expectedPlanSha256: string;
  readonly knownStepIds: readonly string[] | ReadonlySet<string>;
  readonly outstandingStepIds: readonly string[] | ReadonlySet<string>;
  readonly preserveVolumes: boolean;
  readonly preservedStepIds?: readonly string[] | ReadonlySet<string>;
}

export type ParseReleaseHookOutputResult =
  | { readonly ok: true; readonly output: ReleaseHookOutput }
  | {
      readonly ok: false;
      readonly reason: "release-plan-invalid";
      readonly detail: string;
    };

export interface ReleaseHookCommandContext {
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly deadlineMs?: number;
  readonly request: ReleaseHookRequest;
  readonly requestJson: string;
  readonly env: Readonly<Record<string, string>>;
  readonly monotonic: () => number;
  readonly readMountinfo?: () => string;
  readonly nativeRuntime?: boolean;
  readonly requestTempBaseDir?: string;
  readonly resolveLauncher?: () => Promise<ResolvedProgram | undefined>;
  readonly beforeSpawn?: () => boolean | Promise<boolean>;
  readonly supervise?: typeof superviseProcess;
}

export type ReleaseHookCommandRunner = (
  ctx: ReleaseHookCommandContext,
) => Promise<
  | { readonly ok: true; readonly stdout: string | Buffer }
  | { readonly ok: false; readonly detail?: string; readonly timedOut?: boolean }
>;

export interface ExecuteReleaseHookOptions {
  readonly hook: ReleaseHookConfig;
  readonly plan: ClosePlan;
  readonly expectedPlanSha256?: string;
  readonly identity: CheckoutIdentity;
  readonly preserveVolumes: boolean;
  readonly volumeStepIds?: readonly string[];
  readonly priorReceipts?: readonly StepReceipt[];
  readonly outstandingStepIds?: readonly string[];
  readonly ownerRecord: ResourceOwnerRecord | undefined;
  readonly hasLiveOwnership?: (
    record: ResourceOwnerRecord,
    identity: ResolvedCheckoutIdentity,
  ) => boolean | Promise<boolean>;
  readonly commands: Pick<SetupCommands, "releaseRetry" | "inspectResource">;
  readonly runCommand?: ReleaseHookCommandRunner;
  readonly beforeSpawn?: () => boolean | Promise<boolean>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly deadlineMs?: number;
  readonly monotonic?: () => number;
  readonly now?: () => Date;
  readonly readMountinfo?: () => string;
}

export type ExecuteReleaseHookResult =
  | {
      readonly ok: true;
      readonly status: "released";
      readonly planSha256: string;
      readonly retainOwnerRecord: false;
      readonly stepReceipts: readonly StepReceipt[];
      readonly remainingStepIds: readonly [];
      readonly mutated: boolean;
    }
  | {
      readonly ok: true;
      readonly status: "preserved-by-policy";
      readonly planSha256: string;
      readonly retainOwnerRecord: true;
      readonly nextOwnerStatus: "preserved-by-policy";
      readonly stepReceipts: readonly StepReceipt[];
      readonly remainingStepIds: readonly [];
      readonly mutated: boolean;
    }
  | {
      readonly ok: false;
      readonly status: "retryable-failure";
      readonly reason: "release-failed";
      readonly planSha256: string;
      readonly retainOwnerRecord: true;
      readonly stepReceipts: readonly StepReceipt[];
      readonly remainingStepIds: readonly string[];
      readonly mutated: boolean;
      readonly retryCommand: string;
      readonly diagnostic: string;
    }
  | {
      readonly ok: false;
      readonly status: "error";
      readonly reason: "resource-ownership-unknown" | "release-plan-invalid" | "release-failed";
      readonly planSha256?: string;
      readonly retainOwnerRecord: true;
      readonly stepReceipts: readonly StepReceipt[];
      readonly remainingStepIds: readonly string[];
      readonly mutated: false;
      readonly nextCommand: string;
      readonly retryCommand?: string;
      readonly inspectCommand?: string;
      readonly diagnostic: string;
    };

function insideRoot(candidate: string, root: string): boolean {
  const normRoot = normalizeAbsolutePath(root);
  return normRoot === "/"
    ? candidate.startsWith("/") && candidate !== "/"
    : candidate.startsWith(normRoot + "/");
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function checkPlainObject(value: unknown, where: string): Record<string, unknown> | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return where + " must be a JSON object";
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return where + " must be a plain object";
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (forbiddenObjectKeys.has(key)) {
      return where + " contains forbidden key " + key;
    }
  }
  return value as Record<string, unknown>;
}

function sanitizeBoundedDetail(raw: string): string | undefined {
  const clean = sanitizeDiagnostic(raw);
  if (clean === "") return undefined;
  return clean.length > releaseHookMaxDetailLength
    ? clean.slice(0, releaseHookMaxDetailLength)
    : clean;
}

function toStringSet(items: readonly string[] | ReadonlySet<string>): ReadonlySet<string> {
  return items instanceof Set ? items : new Set(items);
}

function verifyProcFsForLauncher(
  readMountinfo?: () => string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  if (process.platform !== "linux" && readMountinfo === undefined) return { ok: true };
  let table: ReturnType<typeof parseMounts>;
  try {
    const raw = (readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1")))();
    table = parseMounts(raw);
  } catch {
    return { ok: false, detail: "cannot verify /proc/self/mountinfo before release hook launch" };
  }
  for (const target of ["/proc/self/fd", "/proc/self/fdinfo"]) {
    const mount = resolveMountForPath(table, target);
    if (mount === undefined || mount.type !== "proc") {
      return { ok: false, detail: target + " is not backed by procfs" };
    }
  }
  return { ok: true };
}

function normalizeReceipt(receipt: StepReceipt): StepReceipt {
  const detail = receipt.detail === undefined ? undefined : sanitizeBoundedDetail(receipt.detail);
  return Object.freeze({
    id: receipt.id,
    status: receipt.status,
    updatedAt: receipt.updatedAt,
    ...(detail === undefined ? {} : { detail }),
  });
}

export interface MergeStepReceiptsOptions {
  readonly protectedPreservedStepIds?: readonly string[] | ReadonlySet<string>;
}

// Idempotent per-step receipt merge where "completed" can never silently regress,
// and protected "preserved by policy" step IDs only accept "preserved by policy" receipts.
export function mergeStepReceipts(
  prior: readonly StepReceipt[],
  next: readonly StepReceipt[],
  options?: MergeStepReceiptsOptions,
): readonly StepReceipt[] {
  const order: string[] = [];
  const byId = new Map<string, StepReceipt>();
  const protectedPreserved =
    options?.protectedPreservedStepIds === undefined
      ? new Set<string>()
      : toStringSet(options.protectedPreservedStepIds);

  const apply = (incoming: StepReceipt): void => {
    const clean = normalizeReceipt(incoming);
    if (protectedPreserved.has(clean.id) && clean.status !== "preserved by policy") {
      return;
    }
    const existing = byId.get(clean.id);
    if (existing === undefined) {
      order.push(clean.id);
      byId.set(clean.id, clean);
      return;
    }
    // Completed is terminal: never regress to blocked or preserved-by-policy,
    // and keep the first completion receipt for strict idempotency.
    if (existing.status === "completed") {
      return;
    }
    if (
      existing.status === "preserved by policy" &&
      clean.status === "preserved by policy" &&
      existing.detail === clean.detail
    ) {
      return;
    }
    byId.set(clean.id, clean);
  };

  for (const item of prior) apply(item);
  for (const item of next) apply(item);

  return Object.freeze(order.map((id) => byId.get(id) as StepReceipt));
}

export function parseAndValidateReleaseHookOutput(
  raw: string | Buffer,
  options: ValidateReleaseHookOutputOptions,
): ParseReleaseHookOutputResult {
  if (!sha256Pattern.test(options.expectedPlanSha256)) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Expected close-plan SHA-256 digest is invalid",
    };
  }
  if (typeof options.preserveVolumes !== "boolean") {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "preserveVolumes flag must be a boolean",
    };
  }

  const byteLength = Buffer.isBuffer(raw) ? raw.byteLength : Buffer.byteLength(raw, "utf8");
  if (byteLength === 0) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook produced empty output",
    };
  }
  if (byteLength > releaseHookMaxOutputBytes) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail:
        "Release hook output exceeds " + String(releaseHookMaxOutputBytes) + " byte size limit",
    };
  }

  let text: string;
  if (Buffer.isBuffer(raw)) {
    try {
      text = utf8Fatal.decode(raw);
    } catch {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: "Release hook output is not valid UTF-8",
      };
    }
  } else {
    text = raw;
  }

  if (text.trim() === "") {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook produced empty output",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output is not valid JSON",
    };
  }

  const root = checkPlainObject(parsed, "release hook output");
  if (typeof root === "string") {
    return { ok: false, reason: "release-plan-invalid", detail: sanitizeDiagnostic(root) };
  }
  for (const key of Object.getOwnPropertyNames(root)) {
    if (!allowedOutputKeys.has(key)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: "Release hook output contains an unknown root property",
      };
    }
  }

  if (ownProp(root, "schema") !== releaseHookSchemaVersion) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output schema must be 1",
    };
  }

  const planSha256 = ownProp(root, "planSha256");
  if (typeof planSha256 !== "string" || !sha256Pattern.test(planSha256)) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output planSha256 must be a 64-char hex SHA-256",
    };
  }
  if (planSha256 !== options.expectedPlanSha256) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output planSha256 does not match close-plan digest",
    };
  }

  const status = ownProp(root, "status");
  if (typeof status !== "string" || !validHookStatuses.has(status as ReleaseHookStatus)) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail:
        'Release hook output status must be "released", "preserved-by-policy", or "retryable-failure"',
    };
  }
  const hookStatus = status as ReleaseHookStatus;

  const rawRetryable = ownProp(root, "retryable");
  if (rawRetryable !== undefined && typeof rawRetryable !== "boolean") {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output retryable must be a boolean when present",
    };
  }
  if (
    (hookStatus === "released" || hookStatus === "preserved-by-policy") &&
    rawRetryable === true
  ) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output cannot set retryable: true with status " + hookStatus,
    };
  }
  if (hookStatus === "retryable-failure" && rawRetryable === false) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: 'Release hook output cannot set retryable: false with status "retryable-failure"',
    };
  }

  const rawSteps = ownProp(root, "steps");
  if (!Array.isArray(rawSteps)) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output steps must be an array",
    };
  }

  const knownSet = toStringSet(options.knownStepIds);
  const outstandingSet = toStringSet(options.outstandingStepIds);
  const preservedSet =
    options.preservedStepIds === undefined
      ? new Set<string>()
      : toStringSet(options.preservedStepIds);
  const seenStepIds = new Set<string>();
  const stepsById = new Map<string, ReleaseHookStepResult>();
  const cleanSteps: ReleaseHookStepResult[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const where = "steps[" + String(i) + "]";
    const stepObj = checkPlainObject(rawSteps[i], where);
    if (typeof stepObj === "string") {
      return { ok: false, reason: "release-plan-invalid", detail: sanitizeDiagnostic(stepObj) };
    }
    for (const key of Object.getOwnPropertyNames(stepObj)) {
      if (!allowedStepKeys.has(key)) {
        return {
          ok: false,
          reason: "release-plan-invalid",
          detail: where + " contains an unknown property",
        };
      }
    }
    const id = ownProp(stepObj, "id");
    if (typeof id !== "string" || id === "" || controlChars.test(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: where + ".id must be a non-empty safe string",
      };
    }
    if (!knownSet.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: where + ".id references an unknown step",
      };
    }
    if (seenStepIds.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: sanitizeDiagnostic("Release hook output duplicates step id " + id),
      };
    }
    seenStepIds.add(id);

    const stepStatus = ownProp(stepObj, "status");
    if (typeof stepStatus !== "string" || !validStepStatuses.has(stepStatus as StepReceiptStatus)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: where + '.status must be "completed", "blocked", or "preserved by policy"',
      };
    }

    const rawDetail = ownProp(stepObj, "detail");
    if (rawDetail !== undefined && typeof rawDetail !== "string") {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: where + ".detail must be a string when present",
      };
    }
    const detail = rawDetail === undefined ? undefined : sanitizeBoundedDetail(rawDetail);
    const entry: ReleaseHookStepResult = Object.freeze({
      id,
      status: stepStatus as StepReceiptStatus,
      ...(detail === undefined ? {} : { detail }),
    });
    stepsById.set(id, entry);
    cleanSteps.push(entry);
  }

  const rawRemaining = ownProp(root, "remainingStepIds");
  if (!Array.isArray(rawRemaining)) {
    return {
      ok: false,
      reason: "release-plan-invalid",
      detail: "Release hook output remainingStepIds must be an array",
    };
  }
  const seenRemaining = new Set<string>();
  const cleanRemaining: string[] = [];
  for (let i = 0; i < rawRemaining.length; i++) {
    const id: unknown = rawRemaining[i];
    if (typeof id !== "string" || id === "" || controlChars.test(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: "remainingStepIds[" + String(i) + "] must be a non-empty safe string",
      };
    }
    if (!knownSet.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: "remainingStepIds[" + String(i) + "] references an unknown step",
      };
    }
    if (!outstandingSet.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: sanitizeDiagnostic(
          "remainingStepIds[" + String(i) + "] references non-outstanding step " + id,
        ),
      };
    }
    if (seenRemaining.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: sanitizeDiagnostic("Release hook output duplicates remainingStepId " + id),
      };
    }
    seenRemaining.add(id);
    cleanRemaining.push(id);
  }

  let hasBlocked = false;
  let hasPreserved = false;
  for (const step of cleanSteps) {
    if (preservedSet.has(step.id) && step.status !== "preserved by policy") {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: sanitizeDiagnostic(
          "Release hook output cannot mark policy-preserved step " + step.id + " as " + step.status,
        ),
      };
    }
    if (step.status === "blocked") hasBlocked = true;
    if (step.status === "preserved by policy") hasPreserved = true;
  }

  if (hookStatus === "released") {
    if (cleanRemaining.length > 0) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: 'Release hook status "released" requires empty remainingStepIds',
      };
    }
    if (hasBlocked) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: 'Release hook status "released" contradicts blocked step receipts',
      };
    }
    if (hasPreserved) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: 'Release hook status "released" contradicts preserved-by-policy step receipts',
      };
    }
    for (const id of preservedSet) {
      if (outstandingSet.has(id)) {
        return {
          ok: false,
          reason: "release-plan-invalid",
          detail: sanitizeDiagnostic(
            'Release hook status "released" contradicts policy-preserved step ' + id,
          ),
        };
      }
    }
    for (const id of outstandingSet) {
      if (stepsById.get(id)?.status !== "completed") {
        return {
          ok: false,
          reason: "release-plan-invalid",
          detail: sanitizeDiagnostic(
            'Release hook status "released" did not report outstanding step ' +
              id +
              " as completed",
          ),
        };
      }
    }
  } else if (hookStatus === "preserved-by-policy") {
    if (cleanRemaining.length > 0) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: 'Release hook status "preserved-by-policy" requires empty remainingStepIds',
      };
    }
    if (hasBlocked) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: 'Release hook status "preserved-by-policy" contradicts blocked step receipts',
      };
    }
    if (!hasPreserved) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail:
          'Release hook status "preserved-by-policy" requires at least one preserved-by-policy step',
      };
    }
    for (const id of outstandingSet) {
      const st = stepsById.get(id)?.status;
      if (st !== "completed" && st !== "preserved by policy") {
        return {
          ok: false,
          reason: "release-plan-invalid",
          detail: sanitizeDiagnostic(
            'Release hook status "preserved-by-policy" omitted outstanding step ' + id,
          ),
        };
      }
    }
  } else {
    // retryable-failure
    if (cleanRemaining.length === 0 && !hasBlocked) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail:
          'Release hook status "retryable-failure" requires non-empty remainingStepIds or a blocked step',
      };
    }
    for (const remId of cleanRemaining) {
      const st = stepsById.get(remId)?.status;
      if (st === "completed" || st === "preserved by policy") {
        return {
          ok: false,
          reason: "release-plan-invalid",
          detail: sanitizeDiagnostic(
            "Release hook output lists finished step " + remId + " in remainingStepIds",
          ),
        };
      }
    }
  }

  return {
    ok: true,
    output: Object.freeze({
      schema: releaseHookSchemaVersion,
      planSha256,
      status: hookStatus,
      steps: Object.freeze(cleanSteps),
      remainingStepIds: Object.freeze(cleanRemaining),
      ...(rawRetryable === undefined ? {} : { retryable: rawRetryable }),
    }),
  };
}

function createPrivateRequestFile(
  requestJson: string,
  baseDir?: string,
  readMountinfo?: () => string,
):
  | { readonly ok: true; readonly dir: string; readonly filePath: string }
  | { readonly ok: false; readonly detail: string } {
  let parent: string | undefined;
  if (baseDir !== undefined) {
    if (!isValidAbsolutePath(baseDir)) {
      return { ok: false, detail: "release hook request temp base directory is invalid" };
    }
    parent = normalizeAbsolutePath(baseDir);
  } else {
    const stateHome = process.env.XDG_STATE_HOME;
    const home = process.env.HOME;
    if (stateHome !== undefined && isValidAbsolutePath(stateHome) && !isTmpPath(stateHome)) {
      parent = join(normalizeAbsolutePath(stateHome), "swarmready");
    } else if (home !== undefined && isValidAbsolutePath(home) && !isTmpPath(home)) {
      parent = join(normalizeAbsolutePath(home), ".local", "state", "swarmready");
    } else if (process.platform === "linux") {
      try {
        const raw = (readMountinfo ?? (() => readFileSync("/proc/self/mountinfo", "latin1")))();
        requireTmpfs(raw);
        parent = "/dev/shm";
      } catch {
        // Fall through to fail-closed return.
      }
    }
  }
  if (parent === undefined) {
    return {
      ok: false,
      detail: "cannot determine private directory for release hook request file",
    };
  }

  let dir: string | undefined;
  let dirFd: number | undefined;
  let fileFd: number | undefined;
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    dir = mkdtempSync(join(parent, "release-hook-"));
    dirFd = openSync(dir, dirOpenFlags);
    const openedDir = fstatSync(dirFd, { bigint: true });
    const listedDir = lstatSync(dir, { bigint: true });
    const euid = currentUid();
    if (
      !openedDir.isDirectory() ||
      !listedDir.isDirectory() ||
      openedDir.dev !== listedDir.dev ||
      openedDir.ino !== listedDir.ino ||
      (openedDir.mode & 0o777n) !== 0o700n ||
      (euid !== undefined && openedDir.uid !== BigInt(euid))
    ) {
      throw new Error("private request directory verification failed");
    }
    closeSync(dirFd);
    dirFd = undefined;

    const filePath = join(dir, "request-" + randomUUID() + ".json");
    fileFd = openSync(filePath, requestFileWriteFlags, 0o600);
    fchmodSync(fileFd, 0o600);
    const openedFile = fstatSync(fileFd, { bigint: true });
    if (
      !openedFile.isFile() ||
      openedFile.nlink !== 1n ||
      (openedFile.mode & 0o777n) !== 0o600n ||
      (euid !== undefined && openedFile.uid !== BigInt(euid))
    ) {
      throw new Error("private request file verification failed");
    }
    const payload = Buffer.from(requestJson, "utf8");
    let offset = 0;
    while (offset < payload.length) {
      const written = writeSync(fileFd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error("short write on private request file");
      offset += written;
    }
    closeSync(fileFd);
    fileFd = undefined;
    return { ok: true, dir, filePath };
  } catch {
    if (fileFd !== undefined) {
      try {
        closeSync(fileFd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
    return { ok: false, detail: "failed to create private release hook request file" };
  }
}

export async function defaultRunReleaseHookCommand(
  ctx: ReleaseHookCommandContext,
): Promise<
  | { readonly ok: true; readonly stdout: string | Buffer }
  | { readonly ok: false; readonly detail?: string; readonly timedOut?: boolean }
> {
  const start = ctx.monotonic();
  const relativeDeadline = start + ctx.timeoutMs;
  const deadline =
    ctx.deadlineMs === undefined ? relativeDeadline : Math.min(relativeDeadline, ctx.deadlineMs);
  if (!(ctx.timeoutMs > 0) || !Number.isFinite(deadline)) {
    return { ok: false, detail: "release hook timeout must be positive" };
  }
  if (deadline - start <= 0) {
    return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
  }
  if (!isValidAbsolutePath(ctx.cwd)) {
    return { ok: false, detail: "release hook cwd must be a valid absolute path" };
  }

  const procCheck = verifyProcFsForLauncher(ctx.readMountinfo);
  if (!procCheck.ok) {
    return { ok: false, detail: procCheck.detail };
  }

  const cmd0 = ctx.command[0];
  if (cmd0 === "" || cmd0.includes("\0") || controlChars.test(cmd0)) {
    return { ok: false, detail: "release hook executable is invalid" };
  }
  if (basename(cmd0) === "git") {
    return { ok: false, detail: "release hook command must not invoke git directly" };
  }
  for (let i = 1; i < ctx.command.length; i++) {
    const arg = ctx.command[i];
    if (arg === undefined || arg.includes("\0")) {
      return { ok: false, detail: "release hook argument contains NUL byte" };
    }
  }

  const remainingBeforeLaunch = (): number | undefined => {
    const rem = deadline - ctx.monotonic();
    return rem <= 0 ? undefined : Math.max(1, Math.ceil(rem));
  };

  let candidate: string;
  let realCwdForRelative: string | undefined;
  if (isAbsolute(cmd0)) {
    candidate = cmd0;
  } else if (cmd0.includes("/")) {
    const resolvedRel = resolve(ctx.cwd, cmd0);
    if (!insideRoot(resolvedRel, ctx.cwd)) {
      return { ok: false, detail: "relative release hook command escapes working directory" };
    }
    const realTimeout = remainingBeforeLaunch();
    if (realTimeout === undefined) {
      return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
    }
    try {
      realCwdForRelative = normalizeAbsolutePath(await outside("real", ctx.cwd, "", realTimeout));
    } catch {
      return { ok: false, detail: "release hook cwd could not be resolved" };
    }
    const relTimeout = remainingBeforeLaunch();
    if (relTimeout === undefined) {
      return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
    }
    let realRel: string;
    try {
      realRel = normalizeAbsolutePath(await outside("real", resolvedRel, "", relTimeout));
    } catch {
      return { ok: false, detail: "release hook executable not found" };
    }
    if (!insideRoot(realRel, realCwdForRelative)) {
      return {
        ok: false,
        detail: "relative release hook command symlink escapes working directory",
      };
    }
    if (basename(realRel) === "git") {
      return { ok: false, detail: "release hook command must not invoke git directly" };
    }
    candidate = resolvedRel;
  } else {
    candidate = cmd0;
  }

  const callerPath =
    ctx.env.PATH !== undefined && ctx.env.PATH !== "" ? ctx.env.PATH : inspectionPath;
  let resolvedProg;
  try {
    resolvedProg = await resolveProgram(candidate, callerPath);
  } catch {
    return { ok: false, detail: "release hook executable resolution failed" };
  }
  if (resolvedProg === undefined) {
    return { ok: false, detail: "release hook executable not found" };
  }

  const resolvedProgPath = programPath(resolvedProg);
  if (basename(resolvedProgPath) === "git") {
    return { ok: false, detail: "release hook command must not invoke git directly" };
  }
  const progTimeout = remainingBeforeLaunch();
  if (progTimeout === undefined) {
    return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
  }
  let realResolvedProg: string;
  try {
    realResolvedProg = normalizeAbsolutePath(
      await outside("real", resolvedProgPath, "", progTimeout),
    );
  } catch {
    return { ok: false, detail: "release hook executable could not be resolved" };
  }
  if (basename(realResolvedProg) === "git") {
    return { ok: false, detail: "release hook command must not invoke git directly" };
  }
  if (realCwdForRelative !== undefined && !insideRoot(realResolvedProg, realCwdForRelative)) {
    return {
      ok: false,
      detail: "relative release hook command symlink escapes working directory",
    };
  }

  const isNative = ctx.nativeRuntime ?? process.argv[0] === "scriptc";
  let launcherProg: ResolvedProgram | undefined;
  if (ctx.resolveLauncher !== undefined) {
    try {
      launcherProg = await ctx.resolveLauncher();
    } catch {
      return { ok: false, detail: "release hook launcher runtime resolution failed" };
    }
  } else {
    launcherProg = nodeProgram();
    if (launcherProg === undefined) {
      try {
        launcherProg = await resolveProgram("node", inspectionPath);
      } catch {
        return { ok: false, detail: "release hook launcher runtime resolution failed" };
      }
    }
  }
  if (launcherProg === undefined) {
    return {
      ok: false,
      detail:
        "release hook requires a supported Node.js runtime (unsupported runtime with no node launcher available)",
    };
  }

  const remaining = deadline - ctx.monotonic();
  if (remaining <= 0) {
    return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
  }

  const envPairs: string[] = [];
  for (const [key, value] of Object.entries(ctx.env)) {
    if (key === "SWARMREADY_WITNESS_LOCK") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    if (value.includes("\0")) {
      return { ok: false, detail: "release hook environment contains NUL byte" };
    }
    envPairs.push(key + "=" + value);
  }

  let tempRequestDir: string | undefined;
  let stdinSpec = "-";
  if (isNative) {
    const tempReq = createPrivateRequestFile(
      ctx.requestJson,
      ctx.requestTempBaseDir,
      ctx.readMountinfo,
    );
    if (!tempReq.ok) {
      return { ok: false, detail: tempReq.detail };
    }
    tempRequestDir = tempReq.dir;
    stdinSpec = tempReq.filePath;
  }

  const argv = [
    "-e",
    releaseHookCommandLauncher,
    "--",
    ctx.cwd,
    String(envPairs.length),
    ...envPairs,
    stdinSpec,
    resolvedProgPath,
    ...ctx.command.slice(1),
  ];

  const runSupervise = ctx.supervise ?? superviseProcess;
  let output: Buffer | undefined;
  try {
    if (ctx.beforeSpawn !== undefined) {
      let allowed = false;
      try {
        allowed = (await ctx.beforeSpawn()) === true;
      } catch {
        return { ok: false, detail: "release hook pre-spawn check failed" };
      }
      if (!allowed) {
        return { ok: false, detail: "release hook launch aborted before spawn" };
      }
    }
    const remainingForSpawn = deadline - ctx.monotonic();
    if (remainingForSpawn <= 0) {
      return { ok: false, timedOut: true, detail: "release hook timed out before launch" };
    }
    const superviseTimeoutMs = Math.min(2147483647, Math.ceil(remainingForSpawn) + 1);
    if (isNative) {
      output = await runSupervise(launcherProg, argv, superviseTimeoutMs, true, {
        keepLockEnv: true,
      });
    } else {
      const inputBuffer = Buffer.from(ctx.requestJson, "utf8");
      output = await runSupervise(launcherProg, argv, superviseTimeoutMs, false, {
        input: inputBuffer,
        keepLockEnv: true,
      });
    }
  } finally {
    if (tempRequestDir !== undefined) {
      rmSync(tempRequestDir, { recursive: true, force: true });
    }
  }
  if (ctx.monotonic() >= deadline) {
    return { ok: false, timedOut: true, detail: "release hook exceeded its timeout" };
  }
  if (output === undefined) {
    return { ok: false, detail: "release hook failed or exceeded its timeout" };
  }
  return { ok: true, stdout: output };
}

function chooseHookCwd(
  explicitCwd: string | undefined,
  identity: ResolvedCheckoutIdentity,
): string | undefined {
  if (explicitCwd !== undefined) {
    return isValidAbsolutePath(explicitCwd) ? normalizeAbsolutePath(explicitCwd) : undefined;
  }
  try {
    if (lstatSync(identity.canonicalTarget, { throwIfNoEntry: false })?.isDirectory() === true) {
      return identity.canonicalTarget;
    }
  } catch {
    // Fall back to repoCommon when checkout target is absent.
  }
  return identity.repoCommon;
}

export async function executeReleaseHook(
  options: ExecuteReleaseHookOptions,
): Promise<ExecuteReleaseHookResult> {
  const monotonic = options.monotonic ?? (() => performance.now());
  const now = options.now ?? (() => new Date());
  const runCommand = options.runCommand ?? defaultRunReleaseHookCommand;
  const retryCommand = sanitizeDiagnostic(options.commands.releaseRetry);
  const inspectCommand = sanitizeDiagnostic(options.commands.inspectResource);
  const rawPriorReceipts = options.priorReceipts ?? [];
  const rawProtectedPreservedStepIds = new Set<string>();
  for (const step of options.plan.steps) {
    if (
      typeof step.id === "string" &&
      step.id !== "" &&
      !controlChars.test(step.id) &&
      (step.preserveByPolicy === true ||
        (options.preserveVolumes && options.volumeStepIds?.includes(step.id) === true))
    ) {
      rawProtectedPreservedStepIds.add(step.id);
    }
  }
  if (options.preserveVolumes === true) {
    for (const receipt of rawPriorReceipts) {
      if (receipt.status === "preserved by policy") {
        rawProtectedPreservedStepIds.add(receipt.id);
      }
    }
  }
  const priorReceipts = mergeStepReceipts(rawPriorReceipts, [], {
    protectedPreservedStepIds: rawProtectedPreservedStepIds,
  });

  const failError = (
    reason: "resource-ownership-unknown" | "release-plan-invalid" | "release-failed",
    message: string,
    planSha256: string | undefined,
    remainingStepIds: readonly string[],
  ): ExecuteReleaseHookResult => {
    const useRetry = reason === "release-failed";
    const nextCommand = useRetry ? retryCommand : inspectCommand;
    const suffix = useRetry ? "; retry with: " + retryCommand : "; inspect with: " + inspectCommand;
    const base = {
      ok: false as const,
      status: "error" as const,
      reason,
      ...(planSha256 === undefined ? {} : { planSha256 }),
      retainOwnerRecord: true as const,
      stepReceipts: priorReceipts,
      remainingStepIds: Object.freeze([...remainingStepIds]),
      mutated: false as const,
      nextCommand,
      diagnostic: sanitizeDiagnostic(message + suffix),
    };
    return useRetry ? { ...base, retryCommand } : { ...base, inspectCommand };
  };

  // 1. Verify checkout identity and durable owner record before running anything.
  const resolved = resolveCheckoutIdentity(options.identity);
  if (!resolved.ok) {
    return failError("resource-ownership-unknown", resolved.detail, undefined, []);
  }
  const identity = resolved.identity;
  if (identity.checkoutId !== computeCheckoutId(identity.canonicalTarget, identity.repoCommon)) {
    return failError(
      "resource-ownership-unknown",
      "Checkout identity checkoutId does not match canonicalTarget/repoCommon digest",
      undefined,
      [],
    );
  }

  if (options.ownerRecord === undefined) {
    return failError(
      "resource-ownership-unknown",
      "Missing durable resource owner record for checkout",
      undefined,
      [],
    );
  }
  const recordValid = validateResourceOwnerRecord(options.ownerRecord);
  if (!recordValid.ok) {
    return failError(
      "resource-ownership-unknown",
      "Invalid resource owner record: " + recordValid.detail,
      undefined,
      [],
    );
  }
  if (
    recordValid.record.checkoutId !==
    computeCheckoutId(recordValid.record.canonicalTarget, recordValid.record.repoCommon)
  ) {
    return failError(
      "resource-ownership-unknown",
      "Resource owner record checkoutId does not match canonicalTarget/repoCommon digest",
      undefined,
      [],
    );
  }
  if (!isRecordOwnedByCheckout(recordValid.record, identity)) {
    return failError(
      "resource-ownership-unknown",
      "Resource owner record does not match checkout identity",
      undefined,
      [],
    );
  }

  // 2. Live ownership recheck (fail closed on false or thrown error, zero hook execution).
  if (options.hasLiveOwnership !== undefined) {
    let liveOwned = false;
    try {
      liveOwned = (await options.hasLiveOwnership(recordValid.record, identity)) === true;
    } catch {
      return failError(
        "resource-ownership-unknown",
        "Live resource ownership check threw an error",
        undefined,
        [],
      );
    }
    if (!liveOwned) {
      return failError(
        "resource-ownership-unknown",
        "Live resource ownership could not be verified",
        undefined,
        [],
      );
    }
  }

  // 3. Validate hook configuration and ClosePlan digest / ownership scope.
  if (typeof options.preserveVolumes !== "boolean") {
    return failError(
      "release-plan-invalid",
      "preserveVolumes flag must be a boolean",
      undefined,
      [],
    );
  }
  if (
    (options.hook.outputFormat as unknown) !== "json" ||
    options.hook.command.length === 0 ||
    !Number.isSafeInteger(options.hook.timeoutMs) ||
    options.hook.timeoutMs < 1
  ) {
    return failError(
      "release-plan-invalid",
      "Release hook configuration is invalid",
      undefined,
      [],
    );
  }

  let actualPlanSha256: string;
  try {
    actualPlanSha256 = computeClosePlanSha256(options.plan);
  } catch {
    return failError(
      "release-plan-invalid",
      "Close-plan contains an invalid program handle",
      undefined,
      [],
    );
  }

  if (options.expectedPlanSha256 !== undefined && options.expectedPlanSha256 !== actualPlanSha256) {
    return failError(
      "release-plan-invalid",
      "Close-plan SHA-256 digest does not match expected digest",
      actualPlanSha256,
      [],
    );
  }

  if (
    !isValidAbsolutePath(options.plan.ownerTarget) ||
    normalizeAbsolutePath(options.plan.ownerTarget) !== identity.canonicalTarget
  ) {
    return failError(
      "release-plan-invalid",
      "Close-plan ownerTarget does not match checkout canonicalTarget",
      actualPlanSha256,
      [],
    );
  }

  const knownStepIds: string[] = [];
  const knownSet = new Set<string>();
  const policyPreservedStepIds = new Set<string>();
  for (const step of options.plan.steps) {
    if (typeof step.id !== "string" || step.id === "" || controlChars.test(step.id)) {
      return failError(
        "release-plan-invalid",
        "Close-plan contains an invalid step id",
        actualPlanSha256,
        [],
      );
    }
    if (knownSet.has(step.id)) {
      return failError(
        "release-plan-invalid",
        "Close-plan contains duplicate step id " + step.id,
        actualPlanSha256,
        [],
      );
    }
    if (step.ownerTarget !== undefined) {
      if (step.ownerTarget === "") {
        return failError(
          "resource-ownership-unknown",
          "Close-plan step " + step.id + " is missing ownerTarget",
          actualPlanSha256,
          [],
        );
      }
      if (
        !isValidAbsolutePath(step.ownerTarget) ||
        normalizeAbsolutePath(step.ownerTarget) !== identity.canonicalTarget
      ) {
        return failError(
          "release-plan-invalid",
          "Close-plan step " + step.id + " targets a foreign checkout",
          actualPlanSha256,
          [],
        );
      }
    }
    knownSet.add(step.id);
    knownStepIds.push(step.id);
    if (
      step.preserveByPolicy === true ||
      (options.preserveVolumes && options.volumeStepIds?.includes(step.id) === true)
    ) {
      policyPreservedStepIds.add(step.id);
    }
  }

  const buildRetryableFailure = (
    planSha256: string,
    remaining: readonly string[],
    stepReceipts: readonly StepReceipt[],
    mutated: boolean,
    reasonPrefix?: string,
  ): ExecuteReleaseHookResult => {
    let remainingSummary =
      remaining.length > maxDisplayedRemainingSteps
        ? remaining.slice(0, maxDisplayedRemainingSteps).join(", ") +
          " (+" +
          String(remaining.length - maxDisplayedRemainingSteps) +
          " more)"
        : remaining.join(", ");
    if (remainingSummary.length > releaseHookMaxDetailLength) {
      remainingSummary = remainingSummary.slice(0, releaseHookMaxDetailLength - 3) + "...";
    }
    const prefix =
      reasonPrefix ??
      "Release hook did not complete " +
        String(remaining.length) +
        " step(s) (" +
        remainingSummary +
        ")";
    return {
      ok: false,
      status: "retryable-failure",
      reason: "release-failed",
      planSha256,
      retainOwnerRecord: true,
      stepReceipts,
      remainingStepIds: Object.freeze([...remaining]),
      mutated,
      retryCommand,
      diagnostic: sanitizeDiagnostic(prefix + "; retry with: " + retryCommand),
    };
  };

  // 4. Determine protected preserved steps and the full required outstanding set
  // from the close-plan, prior receipts, and preservation policy before applying
  // any caller selection.
  const priorById = new Map<string, StepReceipt>();
  for (const receipt of priorReceipts) {
    priorById.set(receipt.id, receipt);
  }

  const protectedPreservedStepIds = new Set<string>(policyPreservedStepIds);
  if (options.preserveVolumes === true) {
    for (const id of knownStepIds) {
      if (
        rawProtectedPreservedStepIds.has(id) ||
        priorById.get(id)?.status === "preserved by policy"
      ) {
        protectedPreservedStepIds.add(id);
      }
    }
  }

  const requiredOutstanding: string[] = [];
  for (const id of knownStepIds) {
    if (protectedPreservedStepIds.has(id)) continue;
    if (priorById.get(id)?.status === "completed") continue;
    requiredOutstanding.push(id);
  }

  for (const receipt of rawPriorReceipts) {
    if (!protectedPreservedStepIds.has(receipt.id)) continue;
    if (receipt.status !== "preserved by policy" && receipt.status !== "blocked") {
      return failError(
        "release-plan-invalid",
        "Prior step receipts contradict policy-preserved step " + receipt.id,
        actualPlanSha256,
        requiredOutstanding,
      );
    }
  }

  const outstanding: string[] = [];
  if (options.outstandingStepIds !== undefined) {
    const seenRequested = new Set<string>();
    for (let i = 0; i < options.outstandingStepIds.length; i++) {
      const id = options.outstandingStepIds[i];
      if (typeof id !== "string" || !knownSet.has(id)) {
        return failError(
          "release-plan-invalid",
          "Requested outstandingStepIds[" + String(i) + "] is not in close-plan",
          actualPlanSha256,
          requiredOutstanding,
        );
      }
      if (seenRequested.has(id)) {
        return failError(
          "release-plan-invalid",
          "Requested outstandingStepIds duplicates step id " + id,
          actualPlanSha256,
          requiredOutstanding,
        );
      }
      seenRequested.add(id);
      if (protectedPreservedStepIds.has(id)) continue;
      if (priorById.get(id)?.status === "completed") continue;
      outstanding.push(id);
    }
  } else {
    outstanding.push(...requiredOutstanding);
  }

  // No selected steps to execute: never return "released" or "preserved-by-policy"
  // while any required close-plan step remains pending.
  if (outstanding.length === 0) {
    if (requiredOutstanding.length > 0) {
      return buildRetryableFailure(actualPlanSha256, requiredOutstanding, priorReceipts, false);
    }
    const anyPriorPreserved = knownStepIds.some(
      (id) => priorById.get(id)?.status === "preserved by policy",
    );
    if (protectedPreservedStepIds.size > 0 || anyPriorPreserved) {
      const timestamp = now().toISOString();
      const policyReceipts: StepReceipt[] = [];
      for (const id of knownStepIds) {
        if (policyPreservedStepIds.has(id) && priorById.get(id)?.status !== "preserved by policy") {
          policyReceipts.push({
            id,
            status: "preserved by policy",
            updatedAt: timestamp,
            detail: "preserved by policy",
          });
        }
      }
      const finalReceipts = mergeStepReceipts(priorReceipts, policyReceipts, {
        protectedPreservedStepIds,
      });
      return {
        ok: true,
        status: "preserved-by-policy",
        planSha256: actualPlanSha256,
        retainOwnerRecord: true,
        nextOwnerStatus: "preserved-by-policy",
        stepReceipts: finalReceipts,
        remainingStepIds: [],
        mutated: false,
      };
    }
    const uncompleted = knownStepIds.filter((id) => priorById.get(id)?.status !== "completed");
    if (uncompleted.length > 0) {
      return buildRetryableFailure(actualPlanSha256, uncompleted, priorReceipts, false);
    }
    return {
      ok: true,
      status: "released",
      planSha256: actualPlanSha256,
      retainOwnerRecord: false,
      stepReceipts: priorReceipts,
      remainingStepIds: [],
      mutated: false,
    };
  }

  const cwd = chooseHookCwd(options.cwd, identity);
  if (cwd === undefined) {
    return failError(
      "release-plan-invalid",
      "Release hook cwd must be a valid absolute path",
      actualPlanSha256,
      requiredOutstanding,
    );
  }

  // 5. Build JSON stdin request and invoke hook command under supervision.
  const request: ReleaseHookRequest = Object.freeze({
    schema: releaseHookSchemaVersion,
    repoCommon: identity.repoCommon,
    canonicalTarget: identity.canonicalTarget,
    adminDir: identity.adminDir,
    planSha256: actualPlanSha256,
    preserveVolumes: options.preserveVolumes,
    outstandingStepIds: Object.freeze([...outstanding]),
  });
  const requestJson = JSON.stringify(request) + "\n";

  const sourceEnv = options.env ?? process.env;
  const hookEnv: Record<string, string> = {
    LC_ALL: "C",
    PATH: sourceEnv.PATH !== undefined && sourceEnv.PATH !== "" ? sourceEnv.PATH : inspectionPath,
  };

  let effectiveTimeoutMs = options.hook.timeoutMs;
  if (options.deadlineMs !== undefined) {
    const remainingBeforeLaunch = options.deadlineMs - monotonic();
    if (!(remainingBeforeLaunch > 0)) {
      return buildRetryableFailure(
        actualPlanSha256,
        requiredOutstanding,
        priorReceipts,
        false,
        "Release budget exceeded before hook launch",
      );
    }
    effectiveTimeoutMs = Math.min(
      options.hook.timeoutMs,
      Math.max(1, Math.floor(remainingBeforeLaunch)),
    );
  }

  let cmdResult: Awaited<ReturnType<ReleaseHookCommandRunner>>;
  try {
    cmdResult = await runCommand({
      command: options.hook.command,
      cwd,
      timeoutMs: effectiveTimeoutMs,
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
      request,
      requestJson,
      env: Object.freeze(hookEnv),
      monotonic,
      ...(options.beforeSpawn === undefined ? {} : { beforeSpawn: options.beforeSpawn }),
      ...(options.readMountinfo === undefined ? {} : { readMountinfo: options.readMountinfo }),
    });
  } catch {
    return failError(
      "release-failed",
      "Release hook runner threw an unexpected error",
      actualPlanSha256,
      requiredOutstanding,
    );
  }

  if (!cmdResult.ok) {
    const safeMsg =
      cmdResult.timedOut === true
        ? "Release hook exceeded its timeout"
        : cmdResult.detail !== undefined && cmdResult.detail !== ""
          ? cmdResult.detail
          : "Release hook failed";
    if (cmdResult.timedOut === true && options.deadlineMs !== undefined) {
      return buildRetryableFailure(
        actualPlanSha256,
        requiredOutstanding,
        priorReceipts,
        false,
        safeMsg,
      );
    }
    return failError("release-failed", safeMsg, actualPlanSha256, requiredOutstanding);
  }

  // 6. Strictly validate hook JSON output bound to planSha256 and step IDs.
  const validated = parseAndValidateReleaseHookOutput(cmdResult.stdout, {
    expectedPlanSha256: actualPlanSha256,
    knownStepIds,
    outstandingStepIds: outstanding,
    preserveVolumes: options.preserveVolumes,
    preservedStepIds: protectedPreservedStepIds,
  });
  if (!validated.ok) {
    return failError(
      "release-plan-invalid",
      validated.detail,
      actualPlanSha256,
      requiredOutstanding,
    );
  }

  // Reject any attempt by hook output to regress an already-completed step
  // or overwrite a protected preserved-by-policy step.
  if (options.volumeStepIds !== undefined) {
    if (
      validated.output.status === "released" &&
      options.preserveVolumes &&
      options.volumeStepIds.length > 0
    )
      return failError(
        "release-plan-invalid",
        "Report preserved-by-policy for protected volumes.",
        actualPlanSha256,
        requiredOutstanding,
      );
    for (const step of validated.output.steps) {
      if (step.status === "preserved by policy" && !protectedPreservedStepIds.has(step.id))
        return failError(
          "release-plan-invalid",
          "Only report preservation for protected steps.",
          actualPlanSha256,
          requiredOutstanding,
        );
    }
  }
  for (const step of validated.output.steps) {
    if (priorById.get(step.id)?.status === "completed" && step.status !== "completed") {
      return failError(
        "release-plan-invalid",
        "Release hook output attempted to regress completed step " + step.id,
        actualPlanSha256,
        requiredOutstanding,
      );
    }
    if (protectedPreservedStepIds.has(step.id) && step.status !== "preserved by policy") {
      return failError(
        "release-plan-invalid",
        "Release hook output cannot mark policy-preserved step " + step.id + " as " + step.status,
        actualPlanSha256,
        requiredOutstanding,
      );
    }
  }

  const timestamp = now().toISOString();
  const incomingById = new Map<string, StepReceipt>();
  for (const step of validated.output.steps) {
    incomingById.set(step.id, {
      id: step.id,
      status: step.status,
      updatedAt: timestamp,
      ...(step.detail === undefined ? {} : { detail: step.detail }),
    });
  }
  const incomingReceipts: StepReceipt[] = [];
  for (const id of knownStepIds) {
    const fromHook = incomingById.get(id);
    if (fromHook !== undefined) {
      incomingReceipts.push(fromHook);
    } else if (
      policyPreservedStepIds.has(id) &&
      priorById.get(id)?.status !== "preserved by policy"
    ) {
      incomingReceipts.push({
        id,
        status: "preserved by policy",
        updatedAt: timestamp,
        detail: "preserved by policy",
      });
    }
  }
  const mergedReceipts = mergeStepReceipts(priorReceipts, incomingReceipts, {
    protectedPreservedStepIds,
  });
  const mergedById = new Map<string, StepReceipt>();
  for (const receipt of mergedReceipts) {
    mergedById.set(receipt.id, receipt);
  }

  let newlyCompletedCount = 0;
  for (const receipt of mergedReceipts) {
    if (receipt.status === "completed" && priorById.get(receipt.id)?.status !== "completed") {
      newlyCompletedCount += 1;
    }
  }

  const unfinishedStepIds: string[] = [];
  for (const id of knownStepIds) {
    const st = mergedById.get(id)?.status;
    if (st === "completed") continue;
    if (
      st === "preserved by policy" &&
      (protectedPreservedStepIds.has(id) || incomingById.get(id)?.status === "preserved by policy")
    ) {
      continue;
    }
    unfinishedStepIds.push(id);
  }

  if (validated.output.status === "retryable-failure" || unfinishedStepIds.length > 0) {
    const remainingSet = new Set<string>(validated.output.remainingStepIds);
    for (const id of unfinishedStepIds) {
      remainingSet.add(id);
    }
    const orderedRemaining = knownStepIds.filter((id) => remainingSet.has(id));
    return buildRetryableFailure(
      actualPlanSha256,
      orderedRemaining,
      mergedReceipts,
      newlyCompletedCount > 0,
    );
  }

  const anyPreserved =
    protectedPreservedStepIds.size > 0 ||
    validated.output.status === "preserved-by-policy" ||
    knownStepIds.some((id) => mergedById.get(id)?.status === "preserved by policy");
  if (anyPreserved) {
    return {
      ok: true,
      status: "preserved-by-policy",
      planSha256: actualPlanSha256,
      retainOwnerRecord: true,
      nextOwnerStatus: "preserved-by-policy",
      stepReceipts: mergedReceipts,
      remainingStepIds: [],
      mutated: newlyCompletedCount > 0,
    };
  }

  const uncompleted = knownStepIds.filter((id) => mergedById.get(id)?.status !== "completed");
  if (uncompleted.length > 0) {
    return buildRetryableFailure(
      actualPlanSha256,
      uncompleted,
      mergedReceipts,
      newlyCompletedCount > 0,
    );
  }

  return {
    ok: true,
    status: "released",
    planSha256: actualPlanSha256,
    retainOwnerRecord: false,
    stepReceipts: mergedReceipts,
    remainingStepIds: [],
    mutated: newlyCompletedCount > 0,
  };
}
