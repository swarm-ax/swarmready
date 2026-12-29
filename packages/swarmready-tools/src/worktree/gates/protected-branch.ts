import { shellQuote } from "../../shared/output.ts";
import { evidenceProofRetry } from "../evidence-proof-cli.ts";
import type { Gate, Options, Context } from "../gate.ts";
import { ignoredRetry } from "../ignored-policy.ts";
import { matches } from "../pattern.ts";
import { isDetachedLinked } from "../registrations.ts";

// Verify the caller-supplied policy once per inventory, independently of checkout count.
export async function validPolicy(options: Options, git: Context["git"]): Promise<boolean> {
  const { repo, defaultBranch, refs, patterns } = options;
  if (
    defaultBranch === undefined ||
    defaultBranch.startsWith("-") ||
    defaultBranch.startsWith("refs/")
  )
    return false;
  try {
    const names = [
      "refs/heads/" + defaultBranch,
      ...refs,
      ...patterns.map((pattern) => pattern.replaceAll("*", "x")),
    ];
    for (const name of names) {
      if (!name.startsWith("refs/heads/")) return false;
      await git(repo, ["check-ref-format", name]);
    }
    await git(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + defaultBranch]);
    return true;
  } catch {
    return false;
  }
}

// A retry must neither drop protections nor replay malformed input.
export function policyRetry(options: Options): string {
  const { repo, defaultBranch, refs, patterns } = options;
  function argument(value: string | undefined, name: string): string {
    if (defaultBranch !== undefined && value !== undefined) return shellQuote(value);
    return '"${' + name + ":?Set " + name + ' from trusted branch policy}"';
  }
  // Publication flags are validated on their own, so they replay without
  // placeholders. Dropping one would let the retry skip a publication check.
  const remotes: string[] = [];
  for (const [name, url] of Array.from(options.trustedRemotes ?? new Map<string, string>()))
    remotes.push("--trusted-remote " + shellQuote(name + "=" + url));
  return [
    "swarmready worktree inventory --repo-dir",
    shellQuote(repo),
    ...(options.detached === true ? ["--detached"] : []),
    ...(options.detached === true && defaultBranch === undefined
      ? []
      : ["--default-branch", argument(defaultBranch, "DEFAULT_BRANCH")]),
    ...refs.map((ref, i) => "--protected-ref " + argument(ref, "PROTECTED_REF_" + (i + 1))),
    ...patterns.map(
      (pattern, i) => "--protected-pattern " + argument(pattern, "PROTECTED_PATTERN_" + (i + 1)),
    ),
    ...(options.minIdleHours === undefined
      ? []
      : ["--min-idle-hours", String(options.minIdleHours)]),
    ...(options.walkBudgetMs === undefined
      ? []
      : ["--walk-budget-ms", String(options.walkBudgetMs)]),
    ...ignoredRetry(options.ignored),
    ...evidenceProofRetry(options.evidenceProofCli),
    ...(options.remoteReachability === undefined
      ? []
      : ["--remote-reachability", options.remoteReachability]),
    ...(options.branchPublication === undefined
      ? []
      : ["--branch-publication", options.branchPublication]),
    ...remotes,
    ...(options.forge === undefined
      ? []
      : [
          "--github-repo",
          shellQuote(options.forge.repository),
          "--forge-max-age-ms",
          String(options.forge.maxAgeMs),
        ]),
    ...(options.lookupTimeoutMs === undefined
      ? []
      : ["--lookup-timeout-ms", String(options.lookupTimeoutMs)]),
    // Without --ownership the retry stops at the ownership gate. Without the
    // allowlist it would accept the default unreadable daemons.
    ...(options.ownership === undefined ? [] : ["--ownership", shellQuote(options.ownership)]),
    ...(options.processAllowlist === undefined
      ? []
      : [
          "--process-allowlist",
          options.processAllowlist.length ? shellQuote(options.processAllowlist.join(",")) : "none",
        ]),
    "--json",
  ].join(" ");
}

export const gate: Gate = {
  order: 50,
  reasons: ["unverified-policy", "default-branch", "protected-branch"],
  check({ entry, options, gitRepo, retry }) {
    const { defaultBranch, refs, patterns } = options;
    if (
      (options.detached === true || options.allowDetachedWithoutPolicy === true) &&
      isDetachedLinked(entry)
    )
      return undefined;
    if (defaultBranch === undefined)
      return {
        reason: "unverified-policy",
        next: retry,
      };
    if (entry.branch === null) return undefined;
    const ref = "refs/heads/" + entry.branch;
    if (entry.branch === defaultBranch)
      return { reason: "default-branch", next: gitRepo + " log -1 " + shellQuote(ref) + " --" };
    if (refs.includes(ref) || patterns.some((pattern) => matches(pattern, ref)))
      return {
        reason: "protected-branch",
        next: gitRepo + " show-ref --verify " + shellQuote(ref),
      };
    return undefined;
  },
};
