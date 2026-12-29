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
import { protectTransports } from "../worktree/git.ts";
import { emptyIgnoredPolicy, ignoredFlags, ignoredOption } from "../worktree/ignored-policy.ts";
import { inventory, checkIndex } from "../worktree/inventory.ts";
import { recover } from "../worktree/missing-admin-release.ts";
import { hasUserinfo } from "../worktree/remote-url.ts";
import { parseResourceArgs, runWorktreeResource } from "../worktree/resource-cli.ts";
import { retire } from "../worktree/retire.ts";
import { defaultCommitBudgetMs, defaultSealBudgetMs } from "../worktree/revalidation.ts";
import { sanitizeDiagnostic } from "../worktree/setup-config.ts";
import { parseSetupArgs, runWorktreeSetup } from "../worktree/setup.ts";
import { closeInherited } from "../worktree/supervise-process.ts";

export const schema = {
  name: "worktree",
  description: "--path DIR with inventory or retire",
  commands: ["inventory", "contract", "retire", "setup", "resource", "recover"],
  flags: [
    // --help and --json are listed once in the global schema.
    "--repo-dir D",
    "--path DIR",
    "--detached",
    "--apply",
    "--branch B",
    "--mode advise|auto",
    "--process-visibility MODE",
    "--user-config PATH",
    "--discard-evidence REL=SHA256",
    "--commit-timeout-ms N",
    "--ownership none|CONFIG",
    "--process-allowlist LIST",
    "--min-idle-hours N",
    "--walk-budget-ms N",
    "--default-branch B",
    "--protected-ref REF",
    "--protected-pattern GLOB",
    ...ignoredFlags,
    ...evidenceProofFlags,
    "--github-repo REPO",
    "--branch-publication exact-pr|remote-reachable",
    "--forge-max-age-ms N",
    "--trusted-remote NAME=URL",
    "--remote-reachability MODE",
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
function usage(): never {
  throw new ToolError(
    "WORKTREE_USAGE",
    "Invalid worktree command or option.",
    "Run swarmready help worktree.",
  );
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
export async function run(
  [command, ...args]: string[],
  json = true,
  processMount?: ProcessMountSnapshotter,
): Promise<unknown> {
  checkIndex();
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
                  "process_evidence=" + JSON.stringify(row.process_evidence),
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
    const rows = await inventory(parseOptions(args));
    // Inventory exits 1 when a row needs action, such as recovery-required.
    const error = rowsError(rows.map((row): ExitRow => ({ reason: row.reason, next: row.next })));
    if (json || error !== null) return error === null ? rows : new ToolResult(rows, "", error);
    return rows.map((row) =>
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
  } finally {
    cleanup();
  }
}
