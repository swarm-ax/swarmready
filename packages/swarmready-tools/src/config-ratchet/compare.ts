import {
  canonicalJson,
  object,
  type Config,
  type Override,
  type Rule,
  type Rules,
  type Severity,
  type TypeOption,
} from "./config.ts";
import { policyRule, protectedRules } from "./rule-id.ts";

function policy(rules: Rules): Set<string> {
  const options = rules.get(policyRule)?.options[0];
  return protectedRules(object(options) ? options["rules"] : undefined);
}

type Outcome = Severity | "unset";
type Scope = [files: string[], excludeFiles: string[]];
type Assignment = [scope: Scope, severity: Severity, options: unknown[]];
export type Change =
  | ["rule", rule: string, head: Outcome]
  | ["override", rule: string, head: Outcome, files: string[], excludeFiles: string[]]
  | ["override-order", rule: string, previousWinner: Assignment, nextWinner: Assignment]
  | [
      "options",
      rule: string,
      base: unknown[],
      head: unknown[],
      files?: string[],
      excludeFiles?: string[],
    ]
  | ["plugin", plugin: string, files?: string[], excludeFiles?: string[]]
  | ["ignore-order", base: string[], head: string[]]
  | ["ignore-line", pattern: string]
  | ["ignore-line-order", base: string[], head: string[]]
  | ["lint-flag-added" | "lint-flag-removed", flag: string, value: string | null]
  | ["protected", rule: string, files?: string[], excludeFiles?: string[]]
  | ["setting", setting: TypeOption]
  | ["executable-config", file: string, mode: string, oid: string];

function scopeOf({ files, excludeFiles }: Override): Scope {
  return [files, excludeFiles];
}

function scopedRules(config: Config): Map<string, Override> {
  const scopes = new Map<string, Override>();
  for (const entry of config.overrides) {
    const key = JSON.stringify(scopeOf(entry));
    const previous = scopes.get(key);
    const rules: Rules = new Map<string, Rule>();
    const plugins = new Set<string>();
    if (previous !== undefined) {
      for (const [id, rule] of Array.from(previous.rules)) rules.set(id, rule);
      for (const plugin of previous.plugins) plugins.add(plugin);
    }
    for (const [id, rule] of Array.from(entry.rules)) rules.set(id, rule);
    for (const plugin of entry.plugins) plugins.add(plugin);
    scopes.set(key, {
      files: entry.files,
      excludeFiles: entry.excludeFiles,
      rules,
      plugins,
    });
  }
  return scopes;
}

function disables(config: Config, protectedIds: Set<string>): Map<string, Change> {
  const result = new Map<string, Change>();
  for (const entry of config.overrides) {
    for (const [rule, ruleConfig] of Array.from(entry.rules)) {
      const { severity } = ruleConfig;
      if (severity !== "off" || !protectedIds.has(rule)) continue;
      const change: Change = ["override", rule, "off", entry.files, entry.excludeFiles];
      result.set(JSON.stringify(change), change);
    }
  }
  return result;
}

export function onlyRemovesIgnores(base: string[], head: string[]): boolean {
  let next = 0;
  for (const pattern of base) {
    if (pattern === head[next]) next++;
    else if (pattern.startsWith("!")) return false;
  }
  return next === head.length;
}

function comparableOptions(options: unknown[]): unknown[] {
  const [first] = options;
  return options.length === 1 && object(first) && Object.keys(first).length === 0 ? [] : options;
}

function mayOverlap(left: string, right: string): boolean {
  // Oxlint expands unanchored basename globs to **/<pattern> and strips a leading ./.
  const normalize = (glob: string) =>
    glob.startsWith("./") ? glob.slice(2) : glob.includes("/") ? glob : `**/${glob}`;
  const a = normalize(left);
  const b = normalize(right);
  // Only prove disjointness from literal text anchored at the start or end.
  // For other syntax, including negation and escapes, assume an overlap.
  const simple = /^[\w./*-]+$/u;
  if (!simple.test(a) || !simple.test(b)) return true;
  if (!a.includes("*") && !b.includes("*")) return a === b;
  const prefix = (glob: string) => glob.split("*", 1)[0] ?? "";
  const suffix = (glob: string) => glob.slice(glob.lastIndexOf("*") + 1).replace(/^\//u, "");
  const aPrefix = prefix(a);
  const bPrefix = prefix(b);
  if (!aPrefix.startsWith(bPrefix) && !bPrefix.startsWith(aPrefix)) return false;
  const aSuffix = suffix(a);
  const bSuffix = suffix(b);
  return aSuffix.endsWith(bSuffix) || bSuffix.endsWith(aSuffix);
}

type RankedAssignment = { index: number; assignment: Assignment };
type RuleAssignments = Map<string, RankedAssignment>;

function orderedAssignments(overrides: Override[], ids: Set<string>): Map<string, RuleAssignments> {
  const byRule = new Map<string, RuleAssignments>();
  for (const [index, entry] of overrides.entries()) {
    const scope = scopeOf(entry);
    const key = JSON.stringify(scope);
    for (const [rule, ruleConfig] of Array.from(entry.rules)) {
      const { severity, options } = ruleConfig;
      if (!ids.has(rule)) continue;
      const assignments = byRule.get(rule) ?? new Map<string, RankedAssignment>();
      // Only the last assignment in the same scope can win for this rule.
      assignments.delete(key);
      assignments.set(key, {
        index,
        assignment: [scope, severity, severity === "off" ? [] : comparableOptions(options)],
      });
      byRule.set(rule, assignments);
    }
  }
  return byRule;
}

const severityRank = { off: 0, warn: 1, error: 2 };

function canWeaken(previous: Assignment, next: Assignment): boolean {
  const [[oldFiles, oldExclusions], oldSeverity, oldOptions] = previous;
  const [[newFiles, newExclusions], newSeverity, newOptions] = next;
  const severityDropped = severityRank[newSeverity] < severityRank[oldSeverity];
  const optionsChanged =
    oldSeverity !== "off" &&
    newSeverity !== "off" &&
    canonicalJson(oldOptions) !== canonicalJson(newOptions);
  if (!severityDropped && !optionsChanged) return false;
  return oldFiles.some((a) =>
    newFiles.some(
      (b) => !newExclusions.includes(a) && !oldExclusions.includes(b) && mayOverlap(a, b),
    ),
  );
}

function* reorderedOverrides(base: Config, head: Config, ids: Set<string>): Generator<Change> {
  const before = orderedAssignments(base.overrides, ids);
  const after = orderedAssignments(head.overrides, ids);
  for (const [rule, previous] of Array.from(before)) {
    const current = after.get(rule);
    if (current === undefined) continue;
    const seen: RankedAssignment[] = [];
    for (const [key, previousEntry] of Array.from(previous)) {
      const { assignment: previousWinner } = previousEntry;
      const entry = current.get(key);
      if (entry === undefined) continue;
      // Keep the seen assignments in HEAD order. Only the tail can have moved
      // from before the current scope in BASE to after it in HEAD.
      let insertion = seen.length;
      while (insertion > 0) {
        const next = seen[insertion - 1];
        if (next === undefined || next.index <= entry.index) break;
        if (canWeaken(previousWinner, next.assignment)) {
          yield ["override-order", rule, previousWinner, next.assignment];
        }
        insertion--;
      }
      seen.splice(insertion, 0, entry);
    }
  }
}

export function regressions(
  base: Config,
  head: Config,
  scope: "root" | "nested",
): Map<string, Change> {
  const oldPolicy = policy(base.rules);
  const newPolicy = policy(head.rules);
  const before = scopedRules(base);
  const after = scopedRules(head);
  const scopes = new Map<string, Override>();
  for (const [key, entry] of Array.from(before)) scopes.set(key, entry);
  for (const [key, entry] of Array.from(after)) scopes.set(key, entry);
  for (const entry of before.values()) {
    if (!entry.rules.has(policyRule)) continue;
    for (const rule of policy(entry.rules)) oldPolicy.add(rule);
  }
  const ids = new Set([...oldPolicy, ...newPolicy]);
  for (const entry of after.values()) {
    if (!entry.rules.has(policyRule)) continue;
    for (const rule of policy(entry.rules)) ids.add(rule);
  }
  const protectedPlugins = new Set([...ids].map((rule) => rule.slice(0, rule.lastIndexOf("/"))));
  const output = new Map<string, Change>();
  const add = (change: Change) => output.set(canonicalJson(change), change);
  if (scope === "root") {
    for (const setting of ["typeAware", "typeCheck"] as const) {
      if (base.typeOptions[setting] === true && head.typeOptions[setting] !== true) {
        add(["setting", setting]);
      }
    }
  }
  function compareOptions(rule: string, old: unknown[], current: unknown[], scope?: Scope) {
    const previous = comparableOptions(old);
    const next = comparableOptions(current);
    if (canonicalJson(previous) === canonicalJson(next)) return;
    add(
      scope === undefined
        ? ["options", rule, previous, next]
        : ["options", rule, previous, next, scope[0], scope[1]],
    );
  }

  for (const plugin of base.plugins) {
    if (protectedPlugins.has(plugin) && !head.plugins.has(plugin)) add(["plugin", plugin]);
  }
  for (const rule of policy(base.rules)) {
    if (!newPolicy.has(rule)) add(["protected", rule]);
  }
  for (const rule of ids) {
    const old = base.rules.get(rule);
    const current = head.rules.get(rule);
    const severity = current?.severity ?? "unset";
    const weakened = old?.severity === "error" && severity !== "error";
    if (weakened) add(["rule", rule, severity]);
    // A disabled or deleted rule needs one exception; its options no longer apply.
    if (severity !== "off" && !(weakened && severity === "unset"))
      compareOptions(rule, old?.options ?? [], current?.options ?? []);
  }

  const oldDisables = disables(base, ids);
  for (const [key, change] of Array.from(disables(head, ids))) {
    if (!oldDisables.has(key)) add(change);
  }

  for (const [key, entry] of Array.from(scopes)) {
    const oldScope = before.get(key);
    const newScope = after.get(key);
    const old = oldScope?.rules ?? new Map<string, Rule>();
    const current = newScope?.rules ?? new Map<string, Rule>();
    for (const plugin of oldScope?.plugins ?? []) {
      if (!protectedPlugins.has(plugin) || base.plugins.has(plugin)) continue;
      if (!head.plugins.has(plugin) && newScope?.plugins.has(plugin) !== true) {
        add(["plugin", plugin, entry.files, entry.excludeFiles]);
      }
    }
    for (const rule of ids) {
      // The root change already accounts for scopes that inherit it on both sides.
      if (!old.has(rule) && !current.has(rule)) continue;
      const oldRule = old.get(rule) ?? base.rules.get(rule);
      const newRule = current.get(rule) ?? head.rules.get(rule);
      const severity = newRule?.severity ?? "unset";
      const weakened =
        (oldRule?.severity === "error" && severity !== "error") ||
        (oldRule?.severity === "warn" && severity === "off");
      if (weakened) add(["override", rule, severity, entry.files, entry.excludeFiles]);
      if (severity !== "off" && !(weakened && severity === "unset")) {
        compareOptions(rule, oldRule?.options ?? [], newRule?.options ?? [], scopeOf(entry));
      }
    }

    if (!old.has(policyRule) && !current.has(policyRule)) continue;
    const oldScopedPolicy = old.has(policyRule) ? policy(old) : policy(base.rules);
    const newScopedPolicy = current.has(policyRule) ? policy(current) : newPolicy;
    for (const rule of oldScopedPolicy) {
      if (!newScopedPolicy.has(rule)) add(["protected", rule, entry.files, entry.excludeFiles]);
    }
  }

  for (const change of reorderedOverrides(base, head, ids)) add(change);
  if (!onlyRemovesIgnores(base.ignorePatterns, head.ignorePatterns)) {
    add(["ignore-order", base.ignorePatterns, head.ignorePatterns]);
  }
  return output;
}

function describeScope(files?: string[], excludeFiles?: string[]): string {
  if (files === undefined || excludeFiles === undefined) return "";
  return ` for files ${JSON.stringify(files)} excluding ${JSON.stringify(excludeFiles)}`;
}

export function describe(change: Change): string {
  switch (change[0]) {
    case "rule":
      return `rules[${JSON.stringify(change[1])}] changed from error to ${change[2]}`;
    case "setting":
      return `options.${change[1]} disabled`;
    case "executable-config":
      return "executable Oxlint config added or modified, and it is not executed here: keep its policy in tracked JSON and review the file under CODEOWNERS";
    case "override":
      return `overrides sets ${JSON.stringify(change[1])} to ${change[2]} for files ${JSON.stringify(change[3])} excluding ${JSON.stringify(change[4])}`;
    case "override-order":
      return `override order can weaken ${JSON.stringify(change[1])} where the previous winning override${describeScope(change[2][0][0], change[2][0][1])} overlaps the next winning override${describeScope(change[3][0][0], change[3][0][1])}`;
    case "ignore-order":
      return "ignorePatterns changed beyond removing non-negated patterns in place";
    case "ignore-line":
      return `added ignore pattern ${JSON.stringify(change[1])}`;
    case "ignore-line-order":
      return "ignore lines were reordered, duplicated, or lost a negation";
    case "lint-flag-added":
    case "lint-flag-removed": {
      const [kind, flag, value] = change;
      const action = kind === "lint-flag-added" ? "added" : "removed";
      const argument = value === null ? flag : flag + " " + JSON.stringify(value);
      return `root scripts ${action} ${argument}`;
    }
    case "options": {
      const scope = describeScope(change[4], change[5]);
      return `rule options changed for ${JSON.stringify(change[1])}${scope}`;
    }
    case "plugin": {
      const scope = describeScope(change[2], change[3]);
      return `plugins no longer enables ${JSON.stringify(change[1])}${scope}`;
    }
    case "protected": {
      const scope = describeScope(change[2], change[3]);
      return `no-policy-suppression removed ${JSON.stringify(change[1])} from its protected rules${scope}`;
    }
  }
}
