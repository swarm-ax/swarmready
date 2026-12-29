import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "independent-of-agent-memory",
  order: 5,
  category: "agents",
  title: "Independent of agent memory",
  statement: "Rules live in tooling, checks or files that load by themselves.",
};
