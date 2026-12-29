import type { BuiltinCriterion } from "../types.ts";

export const criterion: BuiltinCriterion = {
  id: "agent-friendly",
  order: 1,
  category: "agents",
  title: "Agent friendly",
  statement:
    "Agents build and use the tooling: clear output, and every failure names the next command or edit.",
};
