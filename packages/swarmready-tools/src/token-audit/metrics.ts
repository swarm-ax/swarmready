import {
  PROVIDERS,
  type AuditReport,
  type MetricDelta,
  type ProviderComparison,
  type ProviderName,
  type ProviderSummary,
  type SessionCalls,
  type TokenWeights,
} from "./types.ts";

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r4 = (n: number): number => Math.round(n * 10000) / 10000;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? (values[mid] ?? 0)
    : Math.round(((values[mid - 1] ?? 0) + (values[mid] ?? 0)) / 2);
}

export function summarizeProvider(
  sessions: readonly SessionCalls[],
  weights: TokenWeights,
  options: { top: number; prs?: number | undefined; subagents?: number | undefined },
): ProviderSummary {
  let calls = 0;
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let weighted = 0;
  let weightedRead = 0;
  let contextSum = 0;
  let peakContext = 0;
  const contexts: number[] = [];
  const rows: { id: string; calls: number; w: number; wr: number; ctx: number }[] = [];

  for (const session of sessions) {
    if (session.calls.length === 0) continue;
    let sw = 0;
    let swr = 0;
    let sctx = 0;
    for (const c of session.calls) {
      const ctx = c.input + c.cacheWrite + c.cacheRead;
      const wr = c.cacheRead * weights.cacheRead;
      const w =
        c.input * weights.input +
        c.cacheWrite * weights.cacheWrite +
        wr +
        c.output * weights.output;
      calls += 1;
      inputTokens += c.input;
      cacheWriteTokens += c.cacheWrite;
      cacheReadTokens += c.cacheRead;
      outputTokens += c.output;
      weighted += w;
      weightedRead += wr;
      contextSum += ctx;
      if (ctx > peakContext) peakContext = ctx;
      contexts.push(ctx);
      sw += w;
      swr += wr;
      sctx += ctx;
    }
    rows.push({ id: session.sessionId, calls: session.calls.length, w: sw, wr: swr, ctx: sctx });
  }

  rows.sort((a, b) => b.w - a.w || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const topSessions = rows.slice(0, options.top).map((s) => ({
    sessionId: s.id,
    weightedCost: r2(s.w),
    calls: s.calls,
    avgContext: Math.round(s.ctx / s.calls),
    rereadShare: s.w > 0 ? r4(s.wr / s.w) : 0,
    share: weighted > 0 ? r4(s.w / weighted) : 0,
  }));

  return {
    sessions: rows.length,
    calls,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    avgContext: calls > 0 ? Math.round(contextSum / calls) : 0,
    medianContext: median(contexts),
    peakContext,
    cacheHitRatio: contextSum > 0 ? r4(cacheReadTokens / contextSum) : 0,
    rereadShare: weighted > 0 ? r4(weightedRead / weighted) : 0,
    weightedCost: r2(weighted),
    ...(options.prs === undefined ? {} : { weightedCostPerPr: r2(weighted / options.prs) }),
    ...(options.subagents === undefined
      ? {}
      : { weightedCostPerSubagent: r2(weighted / options.subagents) }),
    topSessions,
  };
}

function deltaOf(before: number, after: number, precision: 2 | 4 = 2): MetricDelta {
  const round = precision === 4 ? r4 : r2;
  return {
    before: round(before),
    after: round(after),
    delta: round(after - before),
    pctDelta: before > 0 ? r2(((after - before) / before) * 100) : null,
  };
}

export function compareProviders(
  before: Partial<Record<ProviderName, ProviderSummary>>,
  after: Partial<Record<ProviderName, ProviderSummary>>,
): Partial<Record<ProviderName, ProviderComparison>> {
  const result: Partial<Record<ProviderName, ProviderComparison>> = {};
  for (const provider of PROVIDERS) {
    const prev = before[provider];
    const curr = after[provider];
    if (prev === undefined || curr === undefined) continue;
    const prevCps = prev.sessions > 0 ? r2(prev.calls / prev.sessions) : 0;
    const currCps = curr.sessions > 0 ? r2(curr.calls / curr.sessions) : 0;
    result[provider] = {
      avgContext: deltaOf(prev.avgContext, curr.avgContext),
      medianContext: deltaOf(prev.medianContext, curr.medianContext),
      peakContext: deltaOf(prev.peakContext, curr.peakContext),
      weightedCost: deltaOf(prev.weightedCost, curr.weightedCost),
      rereadShare: deltaOf(prev.rereadShare, curr.rereadShare, 4),
      callsPerSession: deltaOf(prevCps, currCps),
      ...(prev.weightedCostPerPr !== undefined && curr.weightedCostPerPr !== undefined
        ? { weightedCostPerPr: deltaOf(prev.weightedCostPerPr, curr.weightedCostPerPr) }
        : {}),
      ...(prev.weightedCostPerSubagent !== undefined && curr.weightedCostPerSubagent !== undefined
        ? {
            weightedCostPerSubagent: deltaOf(
              prev.weightedCostPerSubagent,
              curr.weightedCostPerSubagent,
            ),
          }
        : {}),
    };
  }
  return result;
}

const fmtPct = (pct: number | null): string =>
  pct === null ? "n/a" : `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;

export function formatHumanReport(report: AuditReport): string {
  const lines = [`token-audit utc=${report.generatedAt} window=${report.sinceHours}h`];
  for (const provider of PROVIDERS) {
    const s = report.providers[provider];
    if (s === undefined) continue;
    const parts = [
      `provider=${provider}`,
      `sessions=${s.sessions}`,
      `calls=${s.calls}`,
      `avg_ctx=${s.avgContext}`,
      `med_ctx=${s.medianContext}`,
      `peak_ctx=${s.peakContext}`,
      `cache_hit=${(s.cacheHitRatio * 100).toFixed(1)}%`,
      `reread=${(s.rereadShare * 100).toFixed(1)}%`,
      `weighted=${s.weightedCost}`,
    ];
    if (s.weightedCostPerPr !== undefined) parts.push(`per_pr=${s.weightedCostPerPr}`);
    if (s.weightedCostPerSubagent !== undefined)
      parts.push(`per_subagent=${s.weightedCostPerSubagent}`);
    lines.push(parts.join(" "));
    for (const t of s.topSessions) {
      lines.push(
        `  ${t.sessionId} share=${(t.share * 100).toFixed(1)}% calls=${t.calls} avg_ctx=${t.avgContext} reread=${(t.rereadShare * 100).toFixed(1)}% weighted=${t.weightedCost}`,
      );
    }
    const d = report.comparison?.[provider];
    if (d !== undefined) {
      const dp = [
        `  delta(${provider}):`,
        `weighted=${fmtPct(d.weightedCost.pctDelta)}`,
        `avg_ctx=${fmtPct(d.avgContext.pctDelta)}`,
        `med_ctx=${fmtPct(d.medianContext.pctDelta)}`,
        `peak_ctx=${fmtPct(d.peakContext.pctDelta)}`,
        `reread=${d.rereadShare.delta >= 0 ? "+" : ""}${(d.rereadShare.delta * 100).toFixed(1)}pp`,
        `calls/sess=${fmtPct(d.callsPerSession.pctDelta)}`,
      ];
      if (d.weightedCostPerPr !== undefined)
        dp.push(`per_pr=${fmtPct(d.weightedCostPerPr.pctDelta)}`);
      lines.push(dp.join(" "));
    }
  }
  return lines.join("\n");
}
