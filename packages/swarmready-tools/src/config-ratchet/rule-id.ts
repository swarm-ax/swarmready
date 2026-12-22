import { builtInPlugins, defaultProtectedRules } from "./policy-data.generated.ts";

const reasonRule = "swarmready/require-suppression-reason";
export const policyRule = "swarmready/no-policy-suppression";

export function normalizePluginName(name: string): string {
  const plugin = name
    .replace(/\/(?:eslint|oxlint)-plugin$/u, "")
    .replace(/(^|\/)(?:eslint|oxlint)-plugin-/u, "$1");
  return builtInPlugins.get(plugin) ?? builtInPlugins.get(plugin.replace(/^@/u, "")) ?? plugin;
}

export function ruleId(name: string): string {
  const slash = name.lastIndexOf("/");
  if (slash === -1) return `eslint/${name}`;
  return `${normalizePluginName(name.slice(0, slash))}${name.slice(slash)}`;
}

/** Rule IDs that no-policy-suppression protects, given its configured `rules` option. */
export function protectedRules(configured: unknown): Set<string> {
  const ids = new Set<string>();
  if (Array.isArray(configured)) {
    for (const entry of configured as unknown[]) {
      if (typeof entry === "string") ids.add(ruleId(entry));
      else if (typeof entry === "object" && entry !== null) {
        const rule = (entry as Record<string, unknown>)["rule"];
        if (typeof rule === "string") ids.add(ruleId(rule));
      }
    }
  } else for (const id of defaultProtectedRules) ids.add(id);
  ids.add(reasonRule);
  ids.add(policyRule);
  return ids;
}
