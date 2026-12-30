import { resolve } from "node:path";

import { ToolError, ToolResult } from "../shared/output.ts";
import { actionRequired, contract, rowsError, type ExitRow } from "../worktree/contract.ts";
import {
  evidenceProofFlags,
  hasEvidenceProofCli,
  parseEvidenceProofFlag,
  resolveEvidenceProofPolicy,
  type EvidenceProofCliSpec,
} from "../worktree/evidence-proof-cli.ts";
import { github } from "../worktree/forge.ts";
import { emptyOptions, type Options, type ProcessMountSnapshotter } from "../worktree/gate.ts";
import { discoverGit, outside, protectTransports } from "../worktree/git.ts";
import { emptyIgnoredPolicy, ignoredFlags, ignoredOption } from "../worktree/ignored-policy.ts";
import { runDetailedInventory, checkIndex } from "../worktree/inventory.ts";
import { recover } from "../worktree/missing-admin-release.ts";
import { registrations } from "../worktree/registrations.ts";
import { hasUserinfo } from "../worktree/remote-url.ts";
import { parseResourceArgs, runWorktreeResource } from "../worktree/resource-cli.ts";
import { retire } from "../worktree/retire.ts";
import { defaultCommitBudgetMs, defaultSealBudgetMs } from "../worktree/revalidation.ts";
import { t3Sessions } from "../worktree/sessions-t3.ts";
import {
  sessionLinkedRoots,
  sessionPathBatches,
  sessionRealPaths,
  sessionRepo,
  sessionText,
  type SessionHarnessAdapter,
} from "../worktree/sessions.ts";
import { sanitizeDiagnostic } from "../worktree/setup-config.ts";
import { parseSetupArgs, runWorktreeSetup } from "../worktree/setup.ts";
import { closeInherited } from "../worktree/supervise-process.ts";

export const schema = {
  name: "worktree",
  description: "--path DIR with inventory or retire",
  commands: ["inventory", "contract", "retire", "setup", "resource", "recover", "sessions"],
  flags: [
    // --help and --json are listed once in the global schema.
    "--repo-dir D",
    "--harness H",
    "--state P",
    "--repo R",
    "--thread-id ID",
    "--path DIR",
    "--detached",
    "--apply",
    "--branch B",
    "--mode advise|auto",
    "--process-visibility M",
    "--user-config P",
    "--discard-evidence E",
    "--commit-timeout-ms N",
    "--ownership none|CONFIG",
    "--process-allowlist L",
    "--min-idle-hours N",
    "--walk-budget-ms N",
    "--default-branch B",
    "--protected-ref R",
    "--protected-pattern G",
    ...ignoredFlags,
    ...evidenceProofFlags,
    "--github-repo R",
    "--branch-publication M",
    "--forge-max-age-ms N",
    "--trusted-remote R",
    "--remote-reachability M",
    "--lookup-timeout-ms N",
    "--config F",
    "--target D",
    "--source D",
    "--check",
    "--slot N",
    "--allow-tmp-target",
    "--preserve-volumes",
  ],
};
export const codes: ReadonlyMap<string, string> = new Map<string, string>();
function usage(message = "Invalid worktree command or option."): never {
  throw new ToolError("WORKTREE_USAGE", message, "Run swarmready help worktree.");
}
export function parseOptions(args: string[]): Options {
  const cwd = process.cwd();
  const options: Options = emptyOptions(cwd, cwd);
  const evidenceProof: EvidenceProofCliSpec = {};
  let repository: string | undefined;
  let maxAge = 60000;
  for (let i = 0; i < args.length;) {
    const flag = args[i++];
    if (flag === "--detached") {
      if (options.detached === true) usage();
      options.detached = true;
      continue;
    }
    const value = args[i++];
    if (
      value === undefined ||
      (value === "" && flag !== "--ignored-disposable") ||
      value.startsWith("--")
    )
      usage();
    if (flag !== "--trusted-remote" && hasUserinfo(value)) usage();
    if (flag === "--repo-dir") options.repo = resolve(cwd, value);
    else if (flag === "--path") {
      if (options.inventoryPath !== undefined) usage();
      options.inventoryPath = resolve(cwd, value);
    } else if (flag === "--process-allowlist") {
      options.processAllowlist = value === "none" ? [] : value.split(",");
      if (options.processAllowlist.includes(""))
        throw new ToolError(
          "WORKTREE_USAGE",
          "Empty name in --process-allowlist.",
          "Pass comma-separated names or --process-allowlist none.",
        );
    } else if (flag === "--ownership") {
      if (options.ownership !== undefined) usage();
      options.ownership = value === "none" ? value : resolve(cwd, value);
    } else if (flag === "--default-branch") options.defaultBranch = value;
    else if (flag === "--protected-ref") options.refs.push(value);
    else if (flag === "--protected-pattern") options.patterns.push(value);
    else if (flag === "--github-repo") {
      if (!/^[\w-]+\/[\w.-]+$/u.test(value) || repository !== undefined) usage();
      repository = value;
    } else if (flag === "--branch-publication") {
      if (
        options.branchPublication !== undefined ||
        (value !== "exact-pr" && value !== "remote-reachable")
      )
        usage();
      options.branchPublication = value;
    } else if (flag === "--remote-reachability") {
      if (
        options.remoteReachability !== undefined ||
        (value !== "trusted-remote" && value !== "local-tracking")
      )
        usage();
      options.remoteReachability = value;
    } else if (flag === "--trusted-remote") {
      const split = value.indexOf("=");
      const name = value.slice(0, split),
        url = value.slice(split + 1);
      options.trustedRemotes ??= new Map();
      if (
        split < 1 ||
        !url ||
        !/^\w[\w.-]*$/u.test(name) ||
        /[\r\n]/u.test(url) ||
        options.trustedRemotes.has(name)
      )
        usage();
      if (hasUserinfo(url))
        throw new ToolError(
          "WORKTREE_USAGE",
          "Remote " + name + " contains user information.",
          "Pass a URL without user information and configure a credential helper.",
        );
      options.trustedRemotes.set(name, url);
    } else if (flag === "--forge-max-age-ms" || flag === "--lookup-timeout-ms") {
      if (!/^[1-9]\d*$/u.test(value) || Number(value) > 2147483647) usage();
      if (flag === "--forge-max-age-ms") maxAge = Number(value);
      else options.lookupTimeoutMs = Number(value);
    } else if (flag === "--mode") {
      if (value !== "advise" && value !== "auto") usage();
    } else if (flag === "--min-idle-hours" || flag === "--walk-budget-ms") {
      if (!/^\d+(?:\.\d+)?$/u.test(value) || !Number.isFinite(Number(value))) usage();
      if (flag === "--min-idle-hours") options.minIdleHours = Number(value);
      else options.walkBudgetMs = Number(value);
    } else if (flag !== undefined && parseEvidenceProofFlag(evidenceProof, flag, value, cwd)) {
      // Handled by parseEvidenceProofFlag.
    } else if (
      flag === undefined ||
      !ignoredOption((options.ignored ??= emptyIgnoredPolicy()), flag, value)
    )
      usage();
  }
  if (options.remoteReachability === "local-tracking" && options.trustedRemotes !== undefined)
    usage();
  if (options.detached === true && options.inventoryPath !== undefined) usage();
  if (hasEvidenceProofCli(evidenceProof)) options.evidenceProofCli = evidenceProof;
  options.proof = resolveEvidenceProofPolicy(options.evidenceProofCli, undefined, {
    now: () => Date.now(),
    neededHorizonMs: defaultSealBudgetMs + defaultCommitBudgetMs,
  });
  if (repository !== undefined)
    options.forge = github(repository, options.lookupTimeoutMs ?? 15000, maxAge);
  return options;
}
const sessionAdapters = new Map<string, SessionHarnessAdapter>([[t3Sessions.id, t3Sessions]]);
const sessionFlags = ["--harness", "--repo-dir", "--state", "--repo", "--lookup-timeout-ms"];

async function runSessions(args: string[]): Promise<ToolResult> {
  const values = new Map<string, string>();
  const threadIds = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === "--thread-id") {
      if (!sessionText(value) || value.trim() !== value || value.startsWith("--")) usage();
      threadIds.add(value);
      continue;
    }
    if (
      flag === undefined ||
      !sessionFlags.includes(flag) ||
      values.has(flag) ||
      !sessionText(value) ||
      value.startsWith("--")
    )
      usage();
    values.set(flag, value);
  }
  const adapter = sessionAdapters.get(values.get("--harness") ?? "");
  const directory = values.get("--repo-dir");
  const timeout = values.get("--lookup-timeout-ms") ?? "5000";
  if (adapter === undefined) usage("Pass --harness t3.");
  if (directory === undefined) usage("Pass --repo-dir DIR.");
  if (!/^[1-9]\d*$/u.test(timeout) || Number(timeout) > 2147483647)
    usage("Pass a positive integer to --lookup-timeout-ms.");
  const lookupTimeoutMs = Number(timeout);
  const cwd = process.cwd();
  const repoDir = resolve(cwd, directory);
  const override = values.get("--repo");
  let repo: string;
  let primaryRoot: string;
  let linkedWorktreeRoots: string[];
  try {
    const listing = registrations(await discoverGit(undefined, repoDir, cwd, "registrations"));
    if (listing.some((entry) => !entry.pathValid || !sessionText(entry.path))) usage();
    const deadline = performance.now() + 5000;
    const paths: (string | null)[] = [];
    for (const batch of sessionPathBatches(listing.map((entry) => entry.path)))
      paths.push(...(await sessionRealPaths(batch, deadline)));
    const [primary] = paths;
    if (primary === null || primary === undefined) usage();
    primaryRoot = primary;
    const roots = await sessionLinkedRoots(
      listing.slice(1).map((entry) => entry.path),
      paths.slice(1),
      deadline,
    );
    linkedWorktreeRoots = roots.filter((path) => path !== primary);
    repo =
      override ??
      sessionRepo(
        await outside(
          "real",
          (await discoverGit(undefined, repoDir, cwd, "common-dir"))
            .toString("utf8")
            .replace(/\n$/u, ""),
        ),
        (await discoverGit(undefined, repoDir, cwd, "origin-url"))
          .toString("utf8")
          .replace(/\n$/u, ""),
      );
  } catch {
    return usage(
      "Pass a readable Git repository to --repo-dir and use --repo ID for an unsupported origin.",
    );
  }
  const state = values.get("--state");
  const warnings: { code: string; message: string }[] = [];
  const result = await adapter.read({
    repo,
    primaryRoot,
    linkedWorktreeRoots,
    lookupTimeoutMs,
    threadIds: [...threadIds],
    ...(state === undefined ? {} : { state }),
    onIncomplete: (reason, action) => {
      warnings.push({ code: "WORKTREE_SESSIONS_INCOMPLETE", message: reason + " " + action });
    },
  });
  return new ToolResult(
    result,
    `sessions=${result.sessions.length} complete=${result.complete}`,
    null,
    warnings,
    { silent: !result.complete },
  );
}

export async function run(
  [command, ...args]: string[],
  json = true,
  processMount?: ProcessMountSnapshotter,
): Promise<unknown> {
  checkIndex();
  if (command === "sessions") {
    if (process.argv[0] === "scriptc") closeInherited();
    return runSessions(args);
  }
  if (command === "contract" && !args.length) return contract();
  if (command === "retire") {
    if (process.argv[0] === "scriptc") closeInherited();
    const cleanup = protectTransports();
    try {
      const result = await retire(args, json);
      const missing =
        result.configuredPreview === true
          ? result.rows.find((row) => row.reason === "registration-missing")
          : undefined;
      const error =
        rowsError(
          result.rows.map((row): ExitRow => ({
            reason: row.reason,
            next: row.next,
            ...(row.message === undefined ? {} : { message: row.message }),
            ...(row.mutated === undefined ? {} : { mutated: row.mutated }),
          })),
        ) ??
        (missing
          ? new ToolError(actionRequired, "Action required: registration-missing.", missing.next)
          : null);
      const human = result.rows
        .map((row) =>
          [
            row.verdict,
            ...(row.id === undefined ? [] : [row.id]),
            row.reason,
            ...(row.ownership === undefined ? [] : ["ownership=" + row.ownership]),
            ...(row.container_inspection === undefined
              ? []
              : ["container_inspection=" + row.container_inspection]),
            ...(row.message === undefined || row.message === "" ? [] : [row.message]),
            ...(row.process_visibility === undefined
              ? []
              : [
                  "process_visibility=" + row.process_visibility,
                  "process_evidence=" + JSON.stringify(row.process_evidence ?? null),
                  row.exclusions,
                ]),
            ...(row.diagnostic === undefined ? [] : ["diagnostic=" + row.diagnostic]),
            row.next,
          ].join(" "),
        )
        .join("\n");
      return new ToolResult(result.rows, human, error, [...result.warnings]);
    } finally {
      cleanup();
    }
  }
  if (command === "recover") {
    if (process.argv[0] === "scriptc") closeInherited();
    const cleanup = protectTransports();
    try {
      const row = await recover(args, processMount);
      return new ToolResult(row, "", new ToolError(actionRequired, row.message, row.next));
    } finally {
      cleanup();
    }
  }
  if (command === "setup") {
    if (process.argv[0] === "scriptc") closeInherited();
    const parsed = parseSetupArgs(args, process.cwd());
    const cleanup = protectTransports();
    try {
      const result = await runWorktreeSetup({
        configPath: parsed.configPath,
        target: parsed.target,
        ...(parsed.source !== undefined ? { source: parsed.source } : {}),
        check: parsed.check,
        allowTmpTarget: parsed.allowTmpTarget,
      });
      if (result.ok) return json ? result : [];
      const code = result.configError === true ? "WORKTREE_CONFIG" : actionRequired;
      const detail = result.detail ?? "Worktree setup failed.";
      const next = result.next ?? "Run swarmready help worktree.";
      return new ToolResult(result, "", new ToolError(code, detail, next));
    } finally {
      cleanup();
    }
  }
  if (command === "resource") {
    if (process.argv[0] === "scriptc") closeInherited();
    const parsed = parseResourceArgs(args, process.cwd());
    const cleanup = protectTransports();
    try {
      const result = await runWorktreeResource({
        configPath: parsed.configPath,
        target: parsed.target,
        ...(parsed.source !== undefined ? { source: parsed.source } : {}),
        check: parsed.check,
        apply: parsed.apply,
        ...(parsed.slot !== undefined ? { explicitSlot: parsed.slot } : {}),
        allowTmpTarget: parsed.allowTmpTarget,
      });
      if (result.ok) return json ? result : [];
      const code = result.configError === true ? "WORKTREE_CONFIG" : actionRequired;
      const detail = sanitizeDiagnostic(result.detail ?? "Worktree resource failed.");
      const next = sanitizeDiagnostic(result.next ?? "Run swarmready help worktree.");
      return new ToolResult(result, "", new ToolError(code, detail, next));
    } finally {
      cleanup();
    }
  }
  if (command !== "inventory") usage();
  // Native spawn passes through caller descriptors. A stalled Git must never
  // keep a caller pipe open after the inventory command has returned.
  if (process.argv[0] === "scriptc") closeInherited();
  const cleanup = protectTransports();
  try {
    const { rows, warnings } = await runDetailedInventory(parseOptions(args));
    // Inventory exits 1 when a row needs action, such as recovery-required.
    const error = rowsError(rows.map((row): ExitRow => ({ reason: row.reason, next: row.next })));
    if (json || error !== null)
      return error === null && warnings.length === 0
        ? rows
        : new ToolResult(rows, "", error, warnings);
    const human = rows.map((row) =>
      [
        row.verdict,
        row.id,
        row.reason,
        "ownership=" + row.ownership,
        row.next,
        ...(row.secondary === undefined
          ? []
          : ["secondary=" + row.secondary.reason, row.secondary.next]),
      ].join(" "),
    );
    return warnings.length === 0 ? human : new ToolResult(rows, human.join("\n"), null, warnings);
  } finally {
    cleanup();
  }
}
