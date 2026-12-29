import { AsyncLocalStorage } from "node:async_hooks";

import type { ResolvedProgram } from "./git-program.ts";
import type { StallWitnessProvider } from "./platform.ts";

// Inventory uses this witness where flock or the witness directory is
// unavailable, including macOS and unusable directories (F34).
export const noopStallWitness: StallWitnessProvider = {
  probeStalled: () => Promise.resolve("clear"),
  wrapHelper: (_scope, run) => run(),
  handleTimeout: () => Promise.resolve(),
  gcStaleActive: () => Promise.resolve(),
};

// Internal binding between StallWitnessProvider.wrapHelper and superviseProcess.
// Kept in a small leaf module so supervise-process.ts never imports the full
// witness implementation and tests without an active witness pay zero cost.
export interface HelperWitnessLaunch {
  readonly program: ResolvedProgram | "native";
  readonly args: readonly string[];
  readonly file: string;
}

export class StalledWitnessError extends Error {
  readonly reason = "inspection-timeout" as const;
  readonly scope: string;
  readonly witnessPath: string | undefined;
  readonly diagnostic: string;
  constructor(scope: string, witnessPath: string | undefined, diagnostic: string) {
    super("Opaque I/O blocked by stalled witness for " + scope + ".");
    this.name = "StalledWitnessError";
    this.scope = scope;
    this.witnessPath = witnessPath;
    this.diagnostic = diagnostic;
  }
}

export type PrepareHelperResult =
  | { readonly action: "launch"; readonly launch: HelperWitnessLaunch }
  | { readonly action: "bypass" }
  | {
      readonly action: "blocked";
      readonly witnessPath?: string | undefined;
      readonly diagnostic: string | undefined;
    };

export interface ActiveWitnessContext {
  readonly scope: string;
  prepareHelper(scope: string): Promise<PrepareHelperResult>;
  finishHelper(
    scope: string,
    file: string,
    timedOut: boolean,
    pid: number | undefined,
  ): Promise<void>;
}

const key = Symbol.for("@swarm-ax/swarmready-tools/worktree/stall-witness");
const registry = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<ActiveWitnessContext | undefined>;
};
const storage = (registry[key] ??= new AsyncLocalStorage<ActiveWitnessContext | undefined>());

export function activeWitness(): ActiveWitnessContext | undefined {
  return storage.getStore();
}

export function runWithWitnessContext<T>(
  context: ActiveWitnessContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return storage.run(context, run);
}

export function withoutWitnessContext<T>(run: () => Promise<T>): Promise<T> {
  return storage.run(undefined, run);
}
