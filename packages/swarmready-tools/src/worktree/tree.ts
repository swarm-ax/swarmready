import { shellQuote } from "../shared/output.ts";
import type { Context, Gate, Pass } from "./gate.ts";
import {
  canShareTreeConfig,
  InvalidFilter,
  readTreeConfig,
  readTreeConfigWithMeta,
  type SharedTreeConfigResult,
  type TreeConfig,
} from "./tree-config.ts";

type Tree = Context & { treeConfig: TreeConfig; target: string; admin: string; command: string };

async function resolveTreeConfig(
  context: Context,
  pass: Pass,
  target: string,
  admin: string,
): Promise<TreeConfig> {
  if (context.treeConfig !== undefined) return context.treeConfig;
  const { git, common } = context;
  if (!canShareTreeConfig(admin)) {
    const config = await readTreeConfig(git, target);
    context.treeConfig = config;
    return config;
  }
  pass.sharedTreeConfig ??= new Map<string, Promise<SharedTreeConfigResult>>();
  let pending = pass.sharedTreeConfig.get(common);
  let isOwner = false;
  if (pending === undefined) {
    isOwner = true;
    pending = readTreeConfigWithMeta(git, target).then(
      ({ config, hasIncludeIf }): SharedTreeConfigResult => ({
        ok: true,
        shareable: !hasIncludeIf,
        sourceTarget: target,
        config,
        error: undefined,
      }),
      (error: unknown): SharedTreeConfigResult => ({
        ok: false,
        shareable: false,
        sourceTarget: target,
        config: undefined,
        error,
      }),
    );
    pass.sharedTreeConfig.set(common, pending);
  }
  const shared = await pending;
  if (
    shared.ok &&
    shared.config !== undefined &&
    (shared.shareable || shared.sourceTarget === target)
  ) {
    context.treeConfig = shared.config;
    return shared.config;
  }
  if (!shared.ok && isOwner) throw shared.error;
  const config = await readTreeConfig(git, target);
  context.treeConfig = config;
  return config;
}

export function treeGate(
  order: number,
  reasons: string[],
  check: (tree: Tree, pass: Pass) => ReturnType<Gate["check"]>,
): Gate {
  return {
    order,
    reasons,
    async check(context, pass) {
      const { target, git, retry, admin } = context;
      const incomplete = { reason: "inspection-incomplete", next: retry };
      if (target === undefined || admin === undefined) return incomplete;
      try {
        const treeConfig = await resolveTreeConfig(context, pass, target, admin);
        return await check(
          {
            ...context,
            target,
            admin,
            treeConfig,
            git: (cwd, args) => git(cwd, [...treeConfig.overrides, ...args]),
            command: [
              "git",
              "-C",
              shellQuote(target),
              ...treeConfig.overrides.map(shellQuote),
            ].join(" "),
          },
          pass,
        );
      } catch (error) {
        if (error instanceof InvalidFilter)
          return {
            reason: "inspection-incomplete",
            next: "LC_ALL=C git -C " + shellQuote(target) + " config --get-regexp '^filter\\.'",
          };
        return incomplete;
      }
    },
  };
}
