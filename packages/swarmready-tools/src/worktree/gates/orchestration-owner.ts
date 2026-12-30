import type { Gate } from "../gate.ts";

export const gate: Gate = {
  order: 90,
  reasons: ["active-orchestration-owner", "unknown-orchestration-owner"],
  check(context) {
    const { entry, target, admin } = context;
    const { state, next } = context.ownership.inspect({ entry, target, admin });
    if (state !== "clear") return { reason: state + "-orchestration-owner", next };
    return undefined;
  },
};
