import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "balanced-machine-use",
  order: 12,
  category: "architecture",
  title: "Balanced machine use",
  statement: "Weigh CPU, RAM and NVMe wear together, on a host shared by many agents.",
};
