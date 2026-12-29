export type ProviderName = "claude" | "antigravity" | "codex";

export const PROVIDERS: readonly ProviderName[] = ["claude", "antigravity", "codex"];

export interface TokenWeights {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export const DEFAULT_WEIGHTS: Record<ProviderName, TokenWeights> = {
  claude: { input: 1, cacheWrite: 2, cacheRead: 0.1, output: 5 },
  antigravity: { input: 1, cacheWrite: 0, cacheRead: 0.1, output: 6 },
  codex: { input: 1, cacheWrite: 0, cacheRead: 0.1, output: 8 },
};

export interface UsageCall {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export interface SessionCalls {
  sessionId: string;
  calls: UsageCall[];
}

export interface ScanDiagnostics {
  unreadableDirs: number;
  unreadableFiles: number;
  oversizedLines: number;
}

export interface TopSessionSummary {
  sessionId: string;
  weightedCost: number;
  calls: number;
  avgContext: number;
  rereadShare: number;
  share: number;
}

export interface ProviderSummary {
  sessions: number;
  calls: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  avgContext: number;
  medianContext: number;
  peakContext: number;
  cacheHitRatio: number;
  rereadShare: number;
  weightedCost: number;
  weightedCostPerPr?: number | undefined;
  weightedCostPerSubagent?: number | undefined;
  topSessions: TopSessionSummary[];
}

export interface MetricDelta {
  before: number;
  after: number;
  delta: number;
  pctDelta: number | null;
}

export interface ProviderComparison {
  avgContext: MetricDelta;
  medianContext: MetricDelta;
  peakContext: MetricDelta;
  weightedCost: MetricDelta;
  rereadShare: MetricDelta;
  callsPerSession: MetricDelta;
  weightedCostPerPr?: MetricDelta | undefined;
  weightedCostPerSubagent?: MetricDelta | undefined;
}

export interface AuditReport {
  schemaVersion: 1;
  generatedAt: string;
  sinceHours: number;
  providerFilter: ProviderName | "all";
  pathFiltered: boolean;
  weights: Partial<Record<ProviderName, TokenWeights>>;
  prs?: number | undefined;
  subagents?: number | undefined;
  providers: Partial<Record<ProviderName, ProviderSummary>>;
  comparison?: Partial<Record<ProviderName, ProviderComparison>> | undefined;
}
