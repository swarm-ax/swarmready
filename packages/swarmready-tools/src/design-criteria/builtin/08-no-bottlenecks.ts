import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "no-bottlenecks",
  order: 8,
  category: "architecture",
  title: "No bottlenecks",
  statement: "CI and the merge queue stay fast, and work continues when the main branch moves.",
};
