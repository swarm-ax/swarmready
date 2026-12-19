import { lstatSync, readFileSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

import { inspectionPath, nodeProgram, programPath, resolveProgram } from "./git-program.ts";
import { parseMounts, resolveMountForPath } from "./mounts.ts";
import {
  computeClosePlanSha256,
  type ClosePlan,
  type StepReceipt,
  type StepReceiptStatus,
} from "./release.ts";
import {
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
import { superviseProcess } from "./supervise-process.ts";

export const releaseHookSchemaVersion = 1 as const;
export const releaseHookMaxOutputBytes = 65536;
export const releaseHookMaxDetailLength = 512;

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
  "if (args.length < 3) process.exit(2);",
  "const cwd = args[0];",
  "const count = Number(args[1]);",
  "if (!Number.isSafeInteger(count) || count < 0 || args.length < 3 + count) process.exit(2);",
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
  "process.chdir(cwd);",
  "const cmd = args[2 + count];",
  "const cmdArgs = args.slice(3 + count);",
  'const child = cp.spawn(cmd, cmdArgs, { stdio: ["inherit", "pipe", "ignore"], env });',
  "const maxCapture = 65537;",
  "let captured = 0;",
  "let overflow = false;",
  'process.stdout.on("error", () => {});',
  'child.stdout.on("data", (chunk) => {',
  "  if (overflow) return;",
  "  const rem = maxCapture - captured;",
  "  if (chunk.length >= rem) {",
  "    overflow = true;",
  "    if (rem > 0) process.stdout.write(chunk.subarray(0, rem));",
  "    captured = maxCapture;",
  "    try {",
  '      child.kill("SIGKILL");',
  "    } catch {}",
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
  'child.on("close", (code, signal) => {',
  "  if (overflow) {",
  "    process.exitCode = 0;",
  "    return;",
  "  }",
  "  if (signal !== null) {",
  "    process.exitCode = 128 + (os.constants.signals[signal] || 1);",
  "    return;",
  "  }",
  "  process.exitCode = code ?? 1;",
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
  readonly request: ReleaseHookRequest;
  readonly requestJson: string;
  readonly env: Readonly<Record<string, string>>;
  readonly monotonic: () => number;
  readonly readMountinfo?: () => string;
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
  readonly priorReceipts?: readonly StepReceipt[];
  readonly outstandingStepIds?: readonly string[];
  readonly ownerRecord: ResourceOwnerRecord | undefined;
  readonly hasLiveOwnership?: (
    record: ResourceOwnerRecord,
    identity: ResolvedCheckoutIdentity,
  ) => boolean | Promise<boolean>;
  readonly commands: Pick<SetupCommands, "releaseRetry" | "inspectResource">;
  readonly runCommand?: ReleaseHookCommandRunner;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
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

// Idempotent per-step receipt merge where "completed" can never silently regress.
export function mergeStepReceipts(
  prior: readonly StepReceipt[],
  next: readonly StepReceipt[],
): readonly StepReceipt[] {
  const order: string[] = [];
  const byId = new Map<string, StepReceipt>();

  const apply = (incoming: StepReceipt): void => {
    const clean = normalizeReceipt(incoming);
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
        detail: sanitizeDiagnostic("Release hook output contains unknown key " + key),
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
          detail: sanitizeDiagnostic(where + " contains unknown key " + key),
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
        detail: sanitizeDiagnostic("Release hook output references unknown step id " + id),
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
    if (!outstandingSet.has(id)) {
      return {
        ok: false,
        reason: "release-plan-invalid",
        detail: sanitizeDiagnostic(
          "Release hook output remainingStepIds references non-outstanding step id " + id,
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

export async function defaultRunReleaseHookCommand(
  ctx: ReleaseHookCommandContext,
): Promise<
  | { readonly ok: true; readonly stdout: string | Buffer }
  | { readonly ok: false; readonly detail?: string; readonly timedOut?: boolean }
> {
  const start = ctx.monotonic();
  const deadline = start + ctx.timeoutMs;
  if (!(ctx.timeoutMs > 0) || !Number.isFinite(deadline)) {
    return { ok: false, detail: "release hook timeout must be positive" };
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

  let candidate: string;
  if (isAbsolute(cmd0)) {
    candidate = cmd0;
  } else if (cmd0.includes("/")) {
    const resolvedRel = resolve(ctx.cwd, cmd0);
    if (!insideRoot(resolvedRel, ctx.cwd)) {
      return { ok: false, detail: "relative release hook command escapes working directory" };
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

  let launcherProg = nodeProgram();
  if (launcherProg === undefined) {
    try {
      launcherProg = await resolveProgram("node", inspectionPath);
    } catch {
      return { ok: false, detail: "release hook launcher runtime resolution failed" };
    }
  }
  if (launcherProg === undefined) {
    return { ok: false, detail: "release hook launcher runtime not found" };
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

  const argv = [
    "-e",
    releaseHookCommandLauncher,
    "--",
    ctx.cwd,
    String(envPairs.length),
    ...envPairs,
    programPath(resolvedProg),
    ...ctx.command.slice(1),
  ];

  const inputBuffer = Buffer.from(ctx.requestJson, "utf8");
  const output = await superviseProcess(launcherProg, argv, remaining, undefined, {
    input: inputBuffer,
    keepLockEnv: true,
  });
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
  const priorReceipts = mergeStepReceipts(options.priorReceipts ?? [], []);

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
  }

  // 4. Determine outstanding steps (never re-run steps already "completed").
  const priorById = new Map<string, StepReceipt>();
  for (const receipt of priorReceipts) {
    priorById.set(receipt.id, receipt);
  }

  const outstanding: string[] = [];
  if (options.outstandingStepIds !== undefined) {
    const seenRequested = new Set<string>();
    for (const id of options.outstandingStepIds) {
      if (!knownSet.has(id)) {
        return failError(
          "release-plan-invalid",
          "Requested outstanding step id " + id + " is not in close-plan",
          actualPlanSha256,
          [],
        );
      }
      if (seenRequested.has(id)) {
        return failError(
          "release-plan-invalid",
          "Requested outstandingStepIds duplicates step id " + id,
          actualPlanSha256,
          [],
        );
      }
      seenRequested.add(id);
      if (priorById.get(id)?.status === "completed") continue;
      outstanding.push(id);
    }
  } else {
    for (const id of knownStepIds) {
      const priorStatus = priorById.get(id)?.status;
      if (priorStatus === "completed") continue;
      if (options.preserveVolumes && priorStatus === "preserved by policy") continue;
      outstanding.push(id);
    }
  }

  // All steps already satisfied by prior receipts: do not re-invoke hook.
  if (outstanding.length === 0) {
    const anyPriorPreserved = knownStepIds.some(
      (id) => priorById.get(id)?.status === "preserved by policy",
    );
    if (anyPriorPreserved) {
      return {
        ok: true,
        status: "preserved-by-policy",
        planSha256: actualPlanSha256,
        retainOwnerRecord: true,
        nextOwnerStatus: "preserved-by-policy",
        stepReceipts: priorReceipts,
        remainingStepIds: [],
        mutated: false,
      };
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
      outstanding,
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

  let cmdResult: Awaited<ReturnType<ReleaseHookCommandRunner>>;
  try {
    cmdResult = await runCommand({
      command: options.hook.command,
      cwd,
      timeoutMs: options.hook.timeoutMs,
      request,
      requestJson,
      env: Object.freeze(hookEnv),
      monotonic,
      ...(options.readMountinfo === undefined ? {} : { readMountinfo: options.readMountinfo }),
    });
  } catch {
    return failError(
      "release-failed",
      "Release hook runner threw an unexpected error",
      actualPlanSha256,
      outstanding,
    );
  }

  if (!cmdResult.ok) {
    const safeMsg =
      cmdResult.timedOut === true ? "Release hook exceeded its timeout" : "Release hook failed";
    return failError("release-failed", safeMsg, actualPlanSha256, outstanding);
  }

  // 6. Strictly validate hook JSON output bound to planSha256 and step IDs.
  const validated = parseAndValidateReleaseHookOutput(cmdResult.stdout, {
    expectedPlanSha256: actualPlanSha256,
    knownStepIds,
    outstandingStepIds: outstanding,
    preserveVolumes: options.preserveVolumes,
  });
  if (!validated.ok) {
    return failError("release-plan-invalid", validated.detail, actualPlanSha256, outstanding);
  }

  // Reject any attempt by hook output to regress an already-completed step.
  for (const step of validated.output.steps) {
    if (priorById.get(step.id)?.status === "completed" && step.status !== "completed") {
      return failError(
        "release-plan-invalid",
        "Release hook output attempted to regress completed step " + step.id,
        actualPlanSha256,
        outstanding,
      );
    }
  }

  const timestamp = now().toISOString();
  const incomingReceipts: StepReceipt[] = validated.output.steps.map((step) => ({
    id: step.id,
    status: step.status,
    updatedAt: timestamp,
    ...(step.detail === undefined ? {} : { detail: step.detail }),
  }));
  const mergedReceipts = mergeStepReceipts(priorReceipts, incomingReceipts);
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

  if (validated.output.status === "retryable-failure") {
    const remainingSet = new Set<string>(validated.output.remainingStepIds);
    for (const id of outstanding) {
      const st = mergedById.get(id)?.status;
      if (st !== "completed" && st !== "preserved by policy") {
        remainingSet.add(id);
      }
    }
    const orderedRemaining = outstanding.filter((id) => remainingSet.has(id));
    return {
      ok: false,
      status: "retryable-failure",
      reason: "release-failed",
      planSha256: actualPlanSha256,
      retainOwnerRecord: true,
      stepReceipts: mergedReceipts,
      remainingStepIds: Object.freeze(orderedRemaining),
      mutated: newlyCompletedCount > 0,
      retryCommand,
      diagnostic: sanitizeDiagnostic(
        "Release hook did not complete " +
          String(orderedRemaining.length) +
          " step(s) (" +
          orderedRemaining.join(", ") +
          "); retry with: " +
          retryCommand,
      ),
    };
  }

  const anyPreserved =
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
