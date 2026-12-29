import { lstatSync, readdirSync } from "node:fs";
import { parseArgs } from "node:util";

import { atomicWrite, readOptional } from "../shared/files.ts";
import { exitStatus, shellQuote, ToolError, ToolResult, type Warning } from "../shared/output.ts";
import { compareProviders, formatHumanReport, summarizeProvider } from "./metrics.ts";
import { scanProviderSessions } from "./parsers.ts";
import {
  DEFAULT_WEIGHTS,
  PROVIDERS,
  type AuditReport,
  type ProviderName,
  type ProviderSummary,
  type ScanDiagnostics,
  type TokenWeights,
} from "./types.ts";

const parseOptions = {
  "since-hours": { type: "string", default: "24" },
  provider: { type: "string", default: "all" },
  root: { type: "string", multiple: true },
  "path-match": { type: "string" },
  "cache-read-weight": { type: "string" },
  prs: { type: "string" },
  subagents: { type: "string" },
  compare: { type: "string" },
  out: { type: "string" },
  top: { type: "string", default: "12" },
} as const;

const isProvider = (v: string): v is ProviderName =>
  v === "claude" || v === "antigravity" || v === "codex";

const isFiniteNonNeg = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

function fail(code: string, message: string, command: string): ToolError {
  return new ToolError(code, message, `action: ${command}`);
}

function errorResult(error: ToolError): ToolResult {
  return new ToolResult(null, null, error, [], {
    stderr: [`${error.code} ${error.message}`, error.nextAction],
    exitCode: exitStatus(error.code),
  });
}

function finiteOption(
  raw: string,
  flag: string,
  min: number,
  exclusive: boolean,
  example: string,
): number {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || (exclusive ? n <= min : n < min)) {
    throw fail(
      "TOKEN_AUDIT_USAGE",
      `Pass a ${exclusive ? "positive" : "non-negative"} finite number to --${flag}.`,
      `swarmready token-audit --${flag} ${example}`,
    );
  }
  return n;
}

function intOption(raw: string, flag: string, min: number, example: string): number {
  const n = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(n) || n < min) {
    throw fail(
      "TOKEN_AUDIT_USAGE",
      `Pass a ${min === 1 ? "positive" : "non-negative"} integer to --${flag}.`,
      `swarmready token-audit --${flag} ${example}`,
    );
  }
  return n;
}

function validateExplicitRoot(provider: ProviderName, dir: string): void {
  const fix = `swarmready token-audit --root ${provider}=<existing-readable-dir>`;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Root directory for ${provider} is missing or unreadable.`,
      fix,
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Root for ${provider} must be a regular directory (not a symlink or file).`,
      fix,
    );
  }
  try {
    readdirSync(dir);
  } catch {
    throw fail("TOKEN_AUDIT_CONFIG", `Root directory for ${provider} is not readable.`, fix);
  }
}

function parseRoots(entries: readonly string[] | undefined): Map<ProviderName, string[]> {
  const roots = new Map<ProviderName, string[]>();
  for (const entry of entries ?? []) {
    const eq = entry.indexOf("=");
    const provider = eq > 0 ? entry.slice(0, eq) : "";
    const dir = eq > 0 ? entry.slice(eq + 1) : "";
    if (!isProvider(provider) || dir === "") {
      throw fail(
        "TOKEN_AUDIT_USAGE",
        "Pass --root as <claude|antigravity|codex>=<dir>.",
        "swarmready token-audit --root claude=<dir>",
      );
    }
    validateExplicitRoot(provider, dir);
    const list = roots.get(provider) ?? [];
    list.push(dir);
    roots.set(provider, list);
  }
  return roots;
}

interface BaselineSnapshot {
  sinceHours?: number | undefined;
  pathFiltered?: boolean | undefined;
  weights?: Partial<Record<ProviderName, TokenWeights>> | undefined;
  providers: Partial<Record<ProviderName, ProviderSummary>>;
}

const compareAction =
  "swarmready token-audit --out baseline.json && swarmready token-audit --compare baseline.json";

function parseWeights(value: unknown, provider: ProviderName): TokenWeights {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Invalid ${provider} weights in comparison snapshot.`,
      compareAction,
    );
  }
  const w = value as Record<string, unknown>;
  if (
    !isFiniteNonNeg(w.input) ||
    !isFiniteNonNeg(w.cacheWrite) ||
    !isFiniteNonNeg(w.cacheRead) ||
    !isFiniteNonNeg(w.output)
  ) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Invalid ${provider} weights in comparison snapshot.`,
      compareAction,
    );
  }
  return { input: w.input, cacheWrite: w.cacheWrite, cacheRead: w.cacheRead, output: w.output };
}

function parseOptionalMetric(
  value: unknown,
  field: string,
  provider: ProviderName,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isFiniteNonNeg(value)) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Invalid ${field} for ${provider} in comparison snapshot (expected finite non-negative number or null).`,
      compareAction,
    );
  }
  return value;
}

function loadBaseline(filePath: string): BaselineSnapshot {
  const text = readOptional(filePath, (problem) =>
    fail("TOKEN_AUDIT_CONFIG", problem, compareAction),
  );
  if (text === undefined)
    throw fail("TOKEN_AUDIT_CONFIG", `Comparison snapshot not found: ${filePath}.`, compareAction);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Comparison snapshot is not valid JSON: ${filePath}.`,
      compareAction,
    );
  }
  const obj =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const root =
    obj?.schema === 1 &&
    typeof obj.data === "object" &&
    obj.data !== null &&
    !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
  const rawProviders =
    root !== undefined &&
    typeof root.providers === "object" &&
    root.providers !== null &&
    !Array.isArray(root.providers)
      ? (root.providers as Record<string, unknown>)
      : undefined;
  if (root === undefined || rawProviders === undefined) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Comparison snapshot does not contain valid provider metrics: ${filePath}.`,
      compareAction,
    );
  }

  let sinceHours: number | undefined;
  if (root.sinceHours !== undefined) {
    if (
      typeof root.sinceHours !== "number" ||
      !Number.isFinite(root.sinceHours) ||
      root.sinceHours <= 0
    ) {
      throw fail("TOKEN_AUDIT_CONFIG", "Invalid sinceHours in comparison snapshot.", compareAction);
    }
    sinceHours = root.sinceHours;
  }

  let pathFiltered: boolean | undefined;
  if (root.pathFiltered !== undefined) {
    if (typeof root.pathFiltered !== "boolean") {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        "Invalid pathFiltered in comparison snapshot.",
        compareAction,
      );
    }
    pathFiltered = root.pathFiltered;
  }

  let weights: Partial<Record<ProviderName, TokenWeights>> | undefined;
  if (root.weights !== undefined) {
    if (typeof root.weights !== "object" || root.weights === null || Array.isArray(root.weights)) {
      throw fail("TOKEN_AUDIT_CONFIG", "Invalid weights in comparison snapshot.", compareAction);
    }
    weights = {};
    const rw = root.weights as Record<string, unknown>;
    for (const provider of PROVIDERS) {
      if (rw[provider] !== undefined) weights[provider] = parseWeights(rw[provider], provider);
    }
  }

  const providers: Partial<Record<ProviderName, ProviderSummary>> = {};
  let providerCount = 0;
  for (const provider of PROVIDERS) {
    const entry = rawProviders[provider];
    if (entry === undefined) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Invalid ${provider} metrics in comparison snapshot.`,
        compareAction,
      );
    }
    const s = entry as Record<string, unknown>;
    const required = [
      s.sessions,
      s.calls,
      s.avgContext,
      s.medianContext,
      s.peakContext,
      s.rereadShare,
      s.weightedCost,
    ];
    if (!required.every(isFiniteNonNeg)) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Invalid ${provider} metrics in comparison snapshot.`,
        compareAction,
      );
    }
    const perPr = parseOptionalMetric(s.weightedCostPerPr, "weightedCostPerPr", provider);
    const perSub = parseOptionalMetric(
      s.weightedCostPerSubagent,
      "weightedCostPerSubagent",
      provider,
    );
    providers[provider] = {
      sessions: s.sessions as number,
      calls: s.calls as number,
      inputTokens: isFiniteNonNeg(s.inputTokens) ? s.inputTokens : 0,
      cacheWriteTokens: isFiniteNonNeg(s.cacheWriteTokens) ? s.cacheWriteTokens : 0,
      cacheReadTokens: isFiniteNonNeg(s.cacheReadTokens) ? s.cacheReadTokens : 0,
      outputTokens: isFiniteNonNeg(s.outputTokens) ? s.outputTokens : 0,
      avgContext: s.avgContext as number,
      medianContext: s.medianContext as number,
      peakContext: s.peakContext as number,
      cacheHitRatio: isFiniteNonNeg(s.cacheHitRatio) ? s.cacheHitRatio : 0,
      rereadShare: s.rereadShare as number,
      weightedCost: s.weightedCost as number,
      weightedCostPerPr: perPr,
      weightedCostPerSubagent: perSub,
      topSessions: [],
    };
    providerCount += 1;
  }
  if (providerCount === 0) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      "Comparison snapshot contains no provider summaries.",
      compareAction,
    );
  }
  return { sinceHours, pathFiltered, weights, providers };
}

function validateBaselineAlignment(
  baseline: BaselineSnapshot,
  comparePath: string,
  current: {
    selected: readonly ProviderName[];
    sinceHours: number;
    pathFiltered: boolean;
    weights: Partial<Record<ProviderName, TokenWeights>>;
  },
): void {
  const quoted = shellQuote(comparePath);
  const overlap = current.selected.filter((p) => baseline.providers[p] !== undefined);
  if (overlap.length === 0) {
    const avail = PROVIDERS.find((p) => baseline.providers[p] !== undefined) ?? "all";
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      "Comparison snapshot has no providers overlapping the selected --provider filter.",
      `swarmready token-audit --provider ${avail} --compare ${quoted}`,
    );
  }
  if (baseline.sinceHours !== undefined && baseline.sinceHours !== current.sinceHours) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Comparison window mismatch: baseline uses ${baseline.sinceHours}h, current uses ${current.sinceHours}h.`,
      `swarmready token-audit --since-hours ${baseline.sinceHours} --compare ${quoted}`,
    );
  }
  if (baseline.pathFiltered !== undefined && baseline.pathFiltered !== current.pathFiltered) {
    const fix = baseline.pathFiltered
      ? `swarmready token-audit --path-match <substring> --compare ${quoted}`
      : `swarmready token-audit --compare ${quoted}`;
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Comparison path-filter mismatch: baseline has pathFiltered=${baseline.pathFiltered}, current has pathFiltered=${current.pathFiltered}.`,
      fix,
    );
  }
  for (const provider of overlap) {
    const bw = baseline.weights?.[provider];
    const cw = current.weights[provider];
    if (bw === undefined || cw === undefined) continue;
    if (bw.cacheRead !== cw.cacheRead) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Comparison cache-read weight mismatch for ${provider}: baseline=${bw.cacheRead}, current=${cw.cacheRead}.`,
        `swarmready token-audit --cache-read-weight ${bw.cacheRead} --compare ${quoted}`,
      );
    }
    if (bw.input !== cw.input || bw.cacheWrite !== cw.cacheWrite || bw.output !== cw.output) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Comparison token weight mismatch for ${provider}.`,
        compareAction,
      );
    }
  }
}

function collectWarnings(
  provider: ProviderName,
  diag: ScanDiagnostics,
  warnings: Warning[],
  stderr: string[],
): void {
  if (diag.unreadableFiles > 0 || diag.unreadableDirs > 0) {
    const cmd = `chmod -R u+r <${provider}-root> && swarmready token-audit --provider ${provider}`;
    warnings.push({
      code: "TOKEN_AUDIT_UNREADABLE",
      message: `Skipped ${diag.unreadableFiles} unreadable recent file(s) and ${diag.unreadableDirs} unreadable dir(s) for ${provider}. action: ${cmd}`,
    });
    stderr.push(`action: ${cmd}`);
  }
  if (diag.oversizedLines > 0) {
    const cmd = `swarmready token-audit --provider ${provider} --json`;
    warnings.push({
      code: "TOKEN_AUDIT_OVERSIZED_LINE",
      message: `Skipped ${diag.oversizedLines} oversized transcript line(s) for ${provider}. action: ${cmd}`,
    });
    stderr.push(`action: ${cmd}`);
  }
}

export function runTokenAudit(
  args: string[],
  runtime: {
    nowMs?: number | undefined;
    home?: string | undefined;
    maxLineBytes?: number | undefined;
  } = {},
): ToolResult {
  try {
    let values: ReturnType<typeof parseArgs<{ options: typeof parseOptions }>>["values"];
    try {
      values = parseArgs({ args, options: parseOptions, allowPositionals: false }).values;
    } catch (error) {
      throw fail(
        "TOKEN_AUDIT_USAGE",
        error instanceof Error ? error.message : String(error),
        "swarmready token-audit --help",
      );
    }

    const sinceHours = finiteOption(values["since-hours"], "since-hours", 0, true, "24");
    const providerArg = values.provider;
    if (providerArg !== "all" && !isProvider(providerArg)) {
      throw fail(
        "TOKEN_AUDIT_USAGE",
        "Pass --provider all|claude|antigravity|codex.",
        "swarmready token-audit --provider all",
      );
    }
    const selected: readonly ProviderName[] = providerArg === "all" ? PROVIDERS : [providerArg];
    const roots = parseRoots(values.root);
    const pathMatch = values["path-match"];
    if (pathMatch === "") {
      throw fail(
        "TOKEN_AUDIT_USAGE",
        "Pass a non-empty substring to --path-match.",
        "swarmready token-audit --path-match <substring>",
      );
    }
    const crWeight =
      values["cache-read-weight"] === undefined
        ? undefined
        : finiteOption(values["cache-read-weight"], "cache-read-weight", 0, false, "0.25");
    const prs = values.prs === undefined ? undefined : intOption(values.prs, "prs", 1, "1");
    const subagents =
      values.subagents === undefined ? undefined : intOption(values.subagents, "subagents", 1, "1");
    const top = intOption(values.top, "top", 0, "12");

    const weights: Partial<Record<ProviderName, TokenWeights>> = {};
    for (const provider of selected) {
      weights[provider] = {
        ...DEFAULT_WEIGHTS[provider],
        ...(crWeight === undefined ? {} : { cacheRead: crWeight }),
      };
    }

    const baseline = values.compare === undefined ? undefined : loadBaseline(values.compare);
    if (baseline !== undefined && values.compare !== undefined) {
      validateBaselineAlignment(baseline, values.compare, {
        selected,
        sinceHours,
        pathFiltered: pathMatch !== undefined,
        weights,
      });
    }

    const nowMs = runtime.nowMs ?? Date.now();
    const cutoffMs = nowMs - sinceHours * 3_600_000;
    const providers: Partial<Record<ProviderName, ProviderSummary>> = {};
    const warnings: Warning[] = [];
    const stderr: string[] = [];

    for (const provider of selected) {
      const providerWeights = weights[provider] ?? DEFAULT_WEIGHTS[provider];
      const { sessions, diagnostics } = scanProviderSessions(provider, {
        customRoots: roots.get(provider),
        cutoffMs,
        pathMatch,
        home: runtime.home,
        maxLineBytes: runtime.maxLineBytes,
      });
      collectWarnings(provider, diagnostics, warnings, stderr);
      providers[provider] = summarizeProvider(sessions, providerWeights, { top, prs, subagents });
    }

    const report: AuditReport = {
      schemaVersion: 1,
      generatedAt: new Date(nowMs).toISOString(),
      sinceHours,
      providerFilter: providerArg,
      pathFiltered: pathMatch !== undefined,
      weights,
      ...(prs === undefined ? {} : { prs }),
      ...(subagents === undefined ? {} : { subagents }),
      providers,
      ...(baseline === undefined
        ? {}
        : { comparison: compareProviders(baseline.providers, providers) }),
    };

    if (values.out !== undefined) {
      if (values.out === "") {
        throw fail(
          "TOKEN_AUDIT_USAGE",
          "Pass a file path to --out.",
          "swarmready token-audit --out snapshot.json",
        );
      }
      try {
        atomicWrite(values.out, JSON.stringify(report, null, 2) + "\n");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw fail(
          "TOKEN_AUDIT_IO",
          `Cannot write snapshot: ${detail}`,
          "swarmready token-audit --out /tmp/token-audit.json",
        );
      }
    }

    return new ToolResult(
      report,
      formatHumanReport(report),
      null,
      warnings,
      stderr.length > 0 ? { stderr } : undefined,
    );
  } catch (error) {
    if (error instanceof ToolError) return errorResult(error);
    throw error;
  }
}
