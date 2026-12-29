import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "measurements-run-in-parallel",
  order: 15,
  category: "way-of-working",
  title: "Measurements run in parallel",
  statement:
    "Measurements run in parallel with implementation, and only when a change merits them.",
};
