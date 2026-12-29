export interface RunnerPoolRepo {
  readonly repo: string;
  readonly weight: number;
}

export interface RunnerPoolConfig {
  readonly schema: "runner-pool-v1";
  readonly poolCapacity: number;
  readonly burstReserve: number;
  readonly maxRunsPerRepo: number;
  readonly requestTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly maxConcurrency: number;
  readonly repos: readonly RunnerPoolRepo[];
}

export type PoolReadFailureReason =
  | "missing-token"
  | "http-401"
  | "http-403"
  | "http-404"
  | "http-429"
  | "http-5xx"
  | "http-error"
  | "rate-limited"
  | "request-timeout"
  | "total-timeout"
  | "network-error"
  | "invalid-json"
  | "response-too-large"
  | "runs-truncated"
  | "jobs-truncated";

export interface RepoReadFailure {
  readonly repo: string;
  readonly phase: "runs" | "jobs";
  readonly reason: PoolReadFailureReason;
  readonly httpStatus: number | null;
}

export interface RepoDemand {
  readonly repo: string;
  readonly ok: boolean;
  readonly inProgress: number;
  readonly queued: number;
  readonly demand: number;
  readonly sampledRuns: number;
  readonly omittedRuns: number;
  readonly truncated: boolean;
  readonly failure: RepoReadFailure | null;
}

export interface PoolSnapshot {
  readonly selfRepo: string;
  readonly selfReadOk: boolean;
  readonly peerReadOk: boolean;
  readonly ownInProgress: number;
  readonly ownQueued: number;
  readonly ownDemand: number;
  readonly peerInProgress: number;
  readonly peerQueued: number;
  readonly peerDemand: number;
  readonly repos: readonly RepoDemand[];
  readonly failedPeers: readonly RepoReadFailure[];
  readonly selfFailure: RepoReadFailure | null;
  readonly restCalls: number;
  readonly elapsedMs: number;
}

export interface PoolBudgetRequest {
  readonly idealShards: number;
  readonly minShards: number;
  readonly maxShards: number;
  readonly fixedLaneJobs: number;
  readonly maxTwoLaneShards?: number;
  readonly secondLaneCost?: number;
  readonly firstLanePending?: boolean;
}

export interface PoolBudgetDecision {
  readonly poolCapacity: number;
  readonly usablePool: number;
  readonly fairShare: number;
  readonly targetCap: number;
  readonly ownDemand: number;
  readonly peerDemand: number;
  readonly availableSlots: number;
  readonly recommendedShards: number;
  readonly allowSecondLane: boolean;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
}
