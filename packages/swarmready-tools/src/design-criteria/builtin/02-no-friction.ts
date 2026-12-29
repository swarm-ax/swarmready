import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "no-friction",
  order: 2,
  category: "agents",
  title: "No friction",
  statement: "Fix the tool so the step disappears; a reminder to agents counts as friction.",
};
