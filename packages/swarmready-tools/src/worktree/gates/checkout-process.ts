import { shellQuote } from "../../shared/output.ts";
import { containerNext } from "../containers.ts";
import type { Gate } from "../gate.ts";
import { nestedMountNext } from "../mounts.ts";

export const gate: Gate = {
  order: 55,
  reasons: ["container-mount", "nested-mount", "checkout-process", "unknown-checkout-process"],
  async check(context, pass) {
    const { entry, target, admin, processes, options } = context;
    const view = await processes(
      pass.candidates.map(({ target, admin }) => ({ target, admin })),
      options.processAllowlist,
    );
    const next = "lsof -nP +D " + shellQuote(entry.path);
    if (view.failure !== undefined)
      return { reason: "unknown-checkout-process", next: next + " # " + view.failure };
    if (target !== undefined && view.match) {
      try {
        const result = view.match(target, options.processAllowlist, admin);
        if (result.nested !== undefined)
          return {
            reason: "nested-mount",
            next: nestedMountNext(result.nested),
          };
        if (result.container === true)
          return { reason: "container-mount", next: containerNext(result.containerMounts) };
        if (result.active) return { reason: "checkout-process", next };
        if (result.uncertain !== undefined) {
          context.processScanAllowsSecondary = true;
          return {
            reason: "unknown-checkout-process",
            next: next + " # " + JSON.stringify(result.uncertain),
          };
        }
        if (view.partial === false) return undefined;
        context.processScanAllowsSecondary = true;
        return {
          reason: "unknown-checkout-process",
          next: view.partialReason === undefined ? next : next + " # " + view.partialReason,
        };
      } catch {
        return { reason: "unknown-checkout-process", next };
      }
    } else if (view.paths.some((path) => path === target || path.startsWith(target + "/")))
      return { reason: "checkout-process", next };
    if (view.complete) return undefined;
    // Allow secondary working-tree reason only when mountinfo did not fail
    // (for example macOS or an incomplete non-nested process view, #584).
    context.processScanAllowsSecondary = true;
    return {
      reason: "unknown-checkout-process",
      next: view.partialReason === undefined ? next : next + " # " + view.partialReason,
    };
  },
};
