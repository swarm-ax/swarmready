import { parseArgs } from "node:util";

import { atomicWrite, readOptional } from "../shared/files.ts";
import { exitStatus, ToolError, ToolResult } from "../shared/output.ts";
import { compareProviders, formatHumanReport, summarizeProvider } from "./metrics.ts";
import { scanProviderSessions } from "./parsers.ts";
import {
  DEFAULT_WEIGHTS,
  PROVIDERS,
  type AuditReport,
  type ProviderName,
  type ProviderSummary,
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
    const list = roots.get(provider) ?? [];
    list.push(dir);
    roots.set(provider, list);
  }
  return roots;
}

const compareAction =
  "swarmready token-audit --out baseline.json && swarmready token-audit --compare baseline.json";

function loadBaseline(filePath: string): Partial<Record<ProviderName, ProviderSummary>> {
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
  const providers =
    root !== undefined &&
    typeof root.providers === "object" &&
    root.providers !== null &&
    !Array.isArray(root.providers)
      ? (root.providers as Record<string, unknown>)
      : undefined;
  if (providers === undefined) {
    throw fail(
      "TOKEN_AUDIT_CONFIG",
      `Comparison snapshot does not contain valid provider metrics: ${filePath}.`,
      compareAction,
    );
  }
  const out: Partial<Record<ProviderName, ProviderSummary>> = {};
  for (const provider of PROVIDERS) {
    const entry = providers[provider];
    if (entry === undefined) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Invalid ${provider} metrics in comparison snapshot.`,
        compareAction,
      );
    }
    const s = entry as Record<string, unknown>;
    const nums = [
      s.sessions,
      s.calls,
      s.avgContext,
      s.medianContext,
      s.peakContext,
      s.rereadShare,
      s.weightedCost,
    ];
    if (!nums.every((v) => typeof v === "number" && Number.isFinite(v))) {
      throw fail(
        "TOKEN_AUDIT_CONFIG",
        `Invalid ${provider} metrics in comparison snapshot.`,
        compareAction,
      );
    }
    out[provider] = entry as ProviderSummary;
  }
  return out;
}

export function runTokenAudit(
  args: string[],
  runtime: { nowMs?: number | undefined; home?: string | undefined } = {},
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
    const baseline = values.compare === undefined ? undefined : loadBaseline(values.compare);

    const nowMs = runtime.nowMs ?? Date.now();
    const cutoffMs = nowMs - sinceHours * 3_600_000;
    const weights: Partial<Record<ProviderName, TokenWeights>> = {};
    const providers: Partial<Record<ProviderName, ProviderSummary>> = {};

    for (const provider of selected) {
      const providerWeights: TokenWeights = {
        ...DEFAULT_WEIGHTS[provider],
        ...(crWeight === undefined ? {} : { cacheRead: crWeight }),
      };
      weights[provider] = providerWeights;
      const sessions = scanProviderSessions(provider, {
        customRoots: roots.get(provider),
        cutoffMs,
        pathMatch,
        home: runtime.home,
      });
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
      ...(baseline === undefined ? {} : { comparison: compareProviders(baseline, providers) }),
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

    return new ToolResult(report, formatHumanReport(report));
  } catch (error) {
    if (error instanceof ToolError) return errorResult(error);
    throw error;
  }
}
