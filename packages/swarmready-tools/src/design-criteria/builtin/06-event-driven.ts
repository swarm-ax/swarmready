import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "event-driven",
  order: 6,
  category: "agents",
  title: "Event driven",
  statement: "React to events; a timer is only a safety net, and polling loops are out.",
};
