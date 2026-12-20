import { resolve } from "node:path";

import type { EvidenceRef, RefResult, RunVerificationResult } from "../evidence/types.ts";
import { hasUserinfo } from "../shared/evidence-set.ts";
import { shellQuote, ToolError } from "../shared/output.ts";
import {
  missingStore,
  type EvidenceAdapter,
  type ProofMode,
  type ProofPolicy,
  type SetProofOptions,
} from "./export-proof.ts";
import { evidenceProofQuery } from "./git.ts";
import type { EvidenceVerifySpec } from "./setup-config.ts";

export const evidenceProofFlags = [
  "--evidence-proof off|file|set",
  "--evidence-root DIR",
  "--evidence-repo KEY",
];

export type EvidenceProofCliMode = "off" | "file" | "set";

export interface EvidenceProofCliSpec {
  mode?: EvidenceProofCliMode | undefined;
  root?: string | undefined;
  repo?: string | undefined;
}

const defaultCliProofTimeoutMs = 5000;
const repoSegment = /^[a-z0-9._-]+$/u;
const controlOrSurrogate = /[\p{Cc}\p{Cs}]/u;

function usage(message = "Invalid evidence proof option."): never {
  throw new ToolError("WORKTREE_USAGE", message, "Run swarmready help worktree.");
}

export function normalizeEvidenceRepo(input: string): string | undefined {
  if (
    !input ||
    input.trim() !== input ||
    input.startsWith("-") ||
    controlOrSurrogate.test(input) ||
    hasUserinfo(input)
  )
    return undefined;
  const lower = input.toLowerCase();
  if (/^local-[a-f0-9]{12}$/u.test(lower)) return lower;
  const parts = lower.split("/");
  if (parts.length < 2) return undefined;
  if (parts.some((part) => !repoSegment.test(part) || part === "." || part === ".."))
    return undefined;
  if (parts[0]?.startsWith("local-") === true) return undefined;
  return parts.length === 2 && parts[0]?.includes(".") !== true ? "github.com/" + lower : lower;
}

export function parseEvidenceProofFlag(
  spec: EvidenceProofCliSpec,
  flag: string,
  value: string,
  cwd: string,
): boolean {
  if (flag !== "--evidence-proof" && flag !== "--evidence-root" && flag !== "--evidence-repo")
    return false;
  if (
    !value ||
    !value.trim() ||
    value.startsWith("-") ||
    controlOrSurrogate.test(value) ||
    hasUserinfo(value)
  )
    usage("Invalid value for " + flag + ".");
  if (flag === "--evidence-proof") {
    if (spec.mode !== undefined || (value !== "off" && value !== "file" && value !== "set"))
      usage("Set --evidence-proof once to off, file, or set.");
    spec.mode = value;
    return true;
  }
  if (flag === "--evidence-root") {
    if (spec.root !== undefined) usage("Pass --evidence-root at most once.");
    const resolved = resolve(cwd, value);
    if (controlOrSurrogate.test(resolved) || hasUserinfo(resolved))
      usage("Invalid --evidence-root path.");
    spec.root = resolved;
    return true;
  }
  if (spec.repo !== undefined) usage("Pass --evidence-repo at most once.");
  const normalized = normalizeEvidenceRepo(value);
  if (normalized === undefined)
    usage("Pass a valid canonical repository key or owner/repo for --evidence-repo.");
  spec.repo = normalized;
  return true;
}

export function hasEvidenceProofCli(spec: EvidenceProofCliSpec | undefined): boolean {
  return (
    spec !== undefined &&
    (spec.mode !== undefined || spec.root !== undefined || spec.repo !== undefined)
  );
}

export function validateEvidenceProofCli(
  spec: EvidenceProofCliSpec | undefined,
  retireEvidence: EvidenceVerifySpec | undefined,
): ProofMode | undefined {
  const configMode: ProofMode | undefined =
    retireEvidence === undefined ? undefined : retireEvidence.verify === "set-v2" ? "set" : "file";
  const cliMode = spec?.mode;
  if (configMode !== undefined && cliMode !== undefined && cliMode !== configMode) {
    usage(
      "Conflicting --evidence-proof " +
        cliMode +
        " and config retire.evidence.verify " +
        retireEvidence?.verify +
        ".",
    );
  }
  const effective: EvidenceProofCliMode = cliMode ?? configMode ?? "off";
  const hasRoot = spec?.root !== undefined;
  const hasRepo = spec?.repo !== undefined;
  if (effective === "off") {
    if (hasRoot || hasRepo)
      usage("--evidence-root and --evidence-repo cannot be used when --evidence-proof is off.");
    return undefined;
  }
  if (cliMode !== undefined) {
    if (!hasRoot || !hasRepo)
      usage(
        "--evidence-proof " + effective + " requires both --evidence-root and --evidence-repo.",
      );
    return effective;
  }
  if (hasRoot !== hasRepo)
    usage("Provide both --evidence-root and --evidence-repo with configured retire.evidence.");
  return effective;
}

export function createSupervisedEvidenceAdapter(
  root: string,
  repo: string,
  defaultTimeoutMs = defaultCliProofTimeoutMs,
): EvidenceAdapter {
  return {
    async findRefs(filter, timeoutMs) {
      const raw = await evidenceProofQuery(
        JSON.stringify({
          op: "findRefs",
          root,
          repo,
          filter: {
            worktree: filter.worktree,
            path: filter.path,
            ...(filter.sha256 === undefined ? {} : { sha256: filter.sha256 }),
          },
        }),
        root,
        timeoutMs ?? defaultTimeoutMs,
      );
      const res = raw as { ok?: unknown; result?: unknown };
      if (res.ok !== true || !Array.isArray(res.result)) return [];
      return res.result as EvidenceRef[];
    },
    async verifyRef(ref, timeoutMs) {
      const raw = await evidenceProofQuery(
        JSON.stringify({ op: "verifyRef", root, repo, ref }),
        root,
        timeoutMs ?? defaultTimeoutMs,
      );
      const res = raw as { ok?: unknown; result?: unknown };
      if (res.ok !== true || typeof res.result !== "object" || res.result === null)
        return { ok: false, ref, reason: "invalid" };
      return res.result as RefResult;
    },
    async verifyRun(runId, options, timeoutMs) {
      const wireOptions: Record<string, unknown> = {};
      if (options?.checkLinks !== undefined) wireOptions.checkLinks = options.checkLinks;
      if (options?.checkSensitivity !== undefined)
        wireOptions.checkSensitivity = options.checkSensitivity;
      if (options?.allowSensitivityOverride !== undefined)
        wireOptions.allowSensitivityOverride = options.allowSensitivityOverride;
      if (options?.checkExtraFiles !== undefined)
        wireOptions.checkExtraFiles = options.checkExtraFiles;
      if (options?.requireChangeRequestLink !== undefined)
        wireOptions.requireChangeRequestLink = options.requireChangeRequestLink;
      if (options?.maxBytes !== undefined) wireOptions.maxBytes = options.maxBytes;
      if (options?.maxEntries !== undefined) wireOptions.maxEntries = options.maxEntries;
      const raw = await evidenceProofQuery(
        JSON.stringify({ op: "verifyRun", root, repo, runId, options: wireOptions }),
        root,
        timeoutMs ?? defaultTimeoutMs,
      );
      const res = raw as { ok?: unknown; result?: unknown };
      if (res.ok !== true || typeof res.result !== "object" || res.result === null)
        return {
          ok: false,
          version: 1,
          repo,
          runId,
          issues: [{ path: "", reason: "invalid" }],
        };
      return res.result as RunVerificationResult;
    },
  };
}

export function resolveEvidenceProofPolicy(
  spec: EvidenceProofCliSpec | undefined,
  retireEvidence: EvidenceVerifySpec | undefined,
  timing: { readonly now: () => number; readonly neededHorizonMs: number },
): ProofPolicy | undefined {
  const mode = validateEvidenceProofCli(spec, retireEvidence);
  if (mode === undefined) return undefined;
  const timeoutMs =
    retireEvidence === undefined
      ? defaultCliProofTimeoutMs
      : Math.min(retireEvidence.timeoutSeconds * 1000, 2147483647);
  const maxBytes = retireEvidence === undefined ? undefined : retireEvidence.maxMiB * 1024 * 1024;
  const set: SetProofOptions | undefined =
    mode === "set"
      ? {
          allowMultipleRuns: retireEvidence?.allowMultipleRuns ?? false,
          allowSensitivityOverride: retireEvidence?.allowSensitivityOverride ?? false,
          requireChangeRequestLink: retireEvidence?.requireChangeRequestLink ?? false,
          ...(maxBytes === undefined ? {} : { maxBytes }),
          ...(retireEvidence?.maxEntries === undefined
            ? {}
            : { maxEntries: retireEvidence.maxEntries }),
        }
      : undefined;
  const root = spec?.root;
  const repo = spec?.repo;
  if (root === undefined || repo === undefined) {
    // Configured retire.evidence without CLI root/repo stays fail-closed on any evidence file.
    return {
      mode,
      store: missingStore,
      root: "",
      repo: "",
      now: timing.now,
      neededUntil: timing.now() + timing.neededHorizonMs,
      timeoutMs,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(set === undefined ? {} : { set }),
    };
  }
  return {
    mode,
    store: createSupervisedEvidenceAdapter(root, repo, timeoutMs),
    root,
    repo,
    now: timing.now,
    neededUntil: timing.now() + timing.neededHorizonMs,
    timeoutMs,
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(set === undefined ? {} : { set }),
  };
}

export function evidenceProofRetry(spec: EvidenceProofCliSpec | undefined): string[] {
  if (!hasEvidenceProofCli(spec) || spec === undefined) return [];
  const args: string[] = [];
  if (spec.mode !== undefined) args.push("--evidence-proof", spec.mode);
  if (spec.root !== undefined && !controlOrSurrogate.test(spec.root) && !hasUserinfo(spec.root))
    args.push("--evidence-root", shellQuote(spec.root));
  if (spec.repo !== undefined && !controlOrSurrogate.test(spec.repo) && !hasUserinfo(spec.repo))
    args.push("--evidence-repo", shellQuote(spec.repo));
  return args;
}
