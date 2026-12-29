import type { Gate } from "../gate.ts";
import { InspectionTimeoutError } from "../git.ts";
import { verifyBatch } from "../identity.ts";
import { StalledWitnessError } from "../witness-context.ts";

export const gate: Gate = {
  order: 40,
  reasons: ["unreadable-git-identity"],
  async check(context, pass) {
    const { candidate, identityNext, retry } = context;
    const failure = { reason: "unreadable-git-identity", next: identityNext };
    const timeout = { reason: "inspection-timeout", next: retry };
    if (candidate === undefined) return failure;
    try {
      pass.verified ??= verifyBatch(pass.candidates);
      const outcome = (await pass.verified).get(context);
      if (outcome?.kind === "verified") {
        context.admin = outcome.admin;
        return undefined;
      }
      if (outcome?.kind === "timeout") return timeout;
      return failure;
    } catch (error) {
      if (error instanceof InspectionTimeoutError || error instanceof StalledWitnessError)
        return timeout;
      return failure;
    }
  },
};
