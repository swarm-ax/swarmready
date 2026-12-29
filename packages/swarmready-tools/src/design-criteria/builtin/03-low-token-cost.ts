import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "low-token-cost",
  order: 3,
  category: "agents",
  title: "Low token cost",
  statement:
    "Low token cost on every provider in use, including re-read context and wake-ups that change nothing.",
};
