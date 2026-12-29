import { ToolError } from "../shared/output.ts";
import type {
  PoolBudgetDecision,
  PoolBudgetRequest,
  PoolSnapshot,
  RunnerPoolConfig,
} from "./types.ts";

export function decidePoolBudget(
  config: RunnerPoolConfig,
  snapshot: PoolSnapshot,
  req: PoolBudgetRequest,
): PoolBudgetDecision {
  const selfKey = snapshot.selfRepo.toLowerCase();
  const self = config.repos.find(({ repo }) => repo.toLowerCase() === selfKey);
  if (self === undefined)
    throw new ToolError(
      "RUNNER_POOL_CONFIG",
      "The current repository is missing from repos.",
      "action: Set selfRepo to a configured repos[].repo or add its entry and rebalance repos[].weight.",
    );

  const { poolCapacity, burstReserve } = config;
  const { ownDemand, peerDemand, selfReadOk, peerReadOk } = snapshot;
  const usablePool = poolCapacity - burstReserve;
  const fairShare = Math.min(
    usablePool,
    Math.max(1, Math.floor(poolCapacity * self.weight + 1e-9)),
  );

  const degraded = !peerReadOk || !selfReadOk;
  const degradedReason = !selfReadOk
    ? (snapshot.selfFailure?.reason ?? "self-read-failed")
    : !peerReadOk
      ? (snapshot.failedPeers[0]?.reason ?? "peer-read-failed")
      : null;
  const targetCap = degraded
    ? fairShare
    : Math.min(usablePool, Math.max(fairShare, usablePool - peerDemand));
  const availableSlots = selfReadOk ? Math.max(0, targetCap - ownDemand) : 0;

  // The first lane keeps its minimum even when queued jobs consume the budget.
  const floorShards = Math.min(req.maxShards, Math.max(1, req.minShards));
  const desiredShards = Math.min(req.maxShards, Math.max(floorShards, req.idealShards));
  const affordableShards = Math.max(0, availableSlots - req.fixedLaneJobs);
  const recommendedShards = Math.max(floorShards, Math.min(desiredShards, affordableShards));

  const maxTwo = req.maxTwoLaneShards ?? 0;
  const firstLaneCost = recommendedShards + req.fixedLaneJobs;
  const secondLaneCost = req.secondLaneCost ?? firstLaneCost;
  const remainingForSecondLane =
    req.firstLanePending === true ? Math.max(0, availableSlots - firstLaneCost) : availableSlots;
  const allowSecondLane =
    !degraded &&
    maxTwo > 0 &&
    recommendedShards <= maxTwo &&
    remainingForSecondLane >= secondLaneCost;

  return {
    poolCapacity,
    usablePool,
    fairShare,
    targetCap,
    ownDemand,
    peerDemand,
    availableSlots,
    recommendedShards,
    allowSecondLane,
    degraded,
    degradedReason,
  };
}
