import { ToolError } from "../shared/output.ts";
import type {
  PoolBudgetDecision,
  PoolBudgetRequest,
  PoolSnapshot,
  RunnerPoolConfig,
} from "./types.ts";

function requireInteger(
  field: string,
  value: number,
  min: number,
  code = "RUNNER_POOL_USAGE",
): void {
  if (!Number.isSafeInteger(value) || value < min)
    throw new ToolError(
      code,
      "Invalid " + field + ".",
      `action: Set ${field} to a safe integer of at least ${min}.`,
    );
}

function requireDemand(field: string, value: number): void {
  if (!Number.isFinite(value) || value < 0)
    throw new ToolError(
      "RUNNER_POOL_USAGE",
      "Invalid " + field + ".",
      `action: Set ${field} to a finite non-negative number.`,
    );
}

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
  requireInteger("poolCapacity", poolCapacity, 1, "RUNNER_POOL_CONFIG");
  requireInteger("burstReserve", burstReserve, 0, "RUNNER_POOL_CONFIG");
  if (poolCapacity <= burstReserve)
    throw new ToolError(
      "RUNNER_POOL_CONFIG",
      "poolCapacity must exceed burstReserve.",
      "action: Increase poolCapacity or reduce burstReserve so at least one runner slot remains.",
    );
  if (!Number.isFinite(self.weight) || self.weight <= 0 || self.weight > 1)
    throw new ToolError(
      "RUNNER_POOL_CONFIG",
      "Invalid self repository weight.",
      "action: Set the matching repos[].weight to a finite number greater than 0 and at most 1.",
    );

  requireDemand("ownDemand", ownDemand);
  requireDemand("peerDemand", peerDemand);
  requireInteger("minShards", req.minShards, 1);
  requireInteger("maxShards", req.maxShards, req.minShards);
  requireInteger("idealShards", req.idealShards, 1);
  requireInteger("fixedLaneJobs", req.fixedLaneJobs, 0);
  if (req.maxTwoLaneShards !== undefined)
    requireInteger("maxTwoLaneShards", req.maxTwoLaneShards, 0);
  if (req.secondLaneCost !== undefined) requireInteger("secondLaneCost", req.secondLaneCost, 1);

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
  const floorShards = req.minShards;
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
