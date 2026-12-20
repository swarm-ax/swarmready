import { resolve } from "node:path";

import { parse, schema, usage } from "../evidence/cli-args.ts";
import { importLines, openMetrics, planLines, schedule, snippet } from "../evidence/cli-print.ts";
import { loadEvidenceConfigResult } from "../evidence/config.ts";
import { MAX_MANIFEST_BYTES } from "../evidence/records.ts";
import { detectedTestRunner } from "../evidence/root.ts";
import type {
  EvidenceCliOptions,
  EvidenceCliResult,
  MaintenanceIssue,
  PruneOptions,
  PutOptions,
  SizeOptions,
} from "../evidence/types.ts";
import { readOptional } from "../shared/files.ts";
import {
  envelope,
  exitStatus,
  requirePlatform,
  resultEnvelope,
  ToolError,
  toolError,
  ToolResult,
} from "../shared/output.ts";

export { schema };

// The CLI reports these shared runtime codes as the closed evidence codes of
// docs/evidence-store.md. Evidence codes pass through unchanged.
export const codes: ReadonlyMap<string, string> = new Map([
  ["COMMAND_FAILED", "EVIDENCE_IO"],
  ["INVALID_HOST_ID", "EVIDENCE_IO"],
  ["LOCK_BUSY", "EVIDENCE_LOCK_TIMEOUT"],
  ["SQLITE_UNAVAILABLE", "EVIDENCE_UNSUPPORTED_FILESYSTEM"],
  ["UNREADABLE_RECORD", "EVIDENCE_IO"],
  ["UNSUPPORTED_PLATFORM", "EVIDENCE_UNSUPPORTED_OS"],
  ["UNSUPPORTED_RECORD", "EVIDENCE_IO"],
]);

const defaultCommand = "swarmready evidence";
const defaultHelp = "swarmready help evidence";

export async function runEvidenceCli(
  argv: readonly string[],
  options: EvidenceCliOptions = {},
): Promise<EvidenceCliResult> {
  const args = argv.filter((arg) => arg !== "--json");
  const commandName = options.commandName ?? defaultCommand;
  const help = args.includes("--help");
  const subcommand = args[0] ?? "";
  const command = help
    ? options.commandName === undefined
      ? defaultHelp
      : commandName + " --help"
    : schema.commands.includes(subcommand)
      ? commandName + " " + subcommand
      : commandName;
  try {
    requirePlatform();
    const data = help ? schema : await execute(args, options);
    const result = resultEnvelope(
      command,
      help || subcommand === "schema"
        ? {
            ...schema,
            name: options.commandName ?? schema.name,
            commands: [...schema.commands],
            flags: [...schema.flags],
          }
        : data,
    );
    return {
      envelope: result,
      exitCode: result.error === null ? 0 : exitStatus(result.error.code),
    };
  } catch (error) {
    const failure = toolError(error, codes);
    const action =
      options.commandName === undefined
        ? failure.nextAction
        : display(failure.nextAction, commandName);
    return {
      envelope: envelope(command, null, new ToolError(failure.code, failure.message, action)),
      exitCode: exitStatus(failure.code),
    };
  }
}

function display(text: string, commandName: string): string {
  return text.replace(/swarmready (help evidence|evidence)/gu, (_, invocation: string) =>
    invocation === "help evidence" ? commandName + " --help" : commandName,
  );
}

// Entries files hold one small object per source record.
function entries(path: string): unknown[] {
  let text: string | undefined;
  try {
    text = readOptional(path, undefined, MAX_MANIFEST_BYTES);
  } catch (error) {
    return usage("Cannot read --entries " + path + ": " + (error as Error).message);
  }
  if (text === undefined) return usage("Missing --entries file " + path + ".");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!Array.isArray(value)) usage("Supply a JSON array of import entries in --entries.");
  // Each entry is checked field by field; a malformed one is rejected alone.
  return value;
}

export function run(args: string[]): Promise<unknown> {
  return execute(args, {});
}

async function execute(args: string[], options: EvidenceCliOptions): Promise<unknown> {
  const { command, has, need, number, json, paths, runs, digests } = parse(args);
  if (command === "schema") return schema;
  if (command === "init")
    return options.commandName === undefined ? snippet : display(snippet, options.commandName);
  if (has("print-schedule")) {
    const loaded =
      process.env.AGENT_EVIDENCE_ROOT_WITHIN === undefined && detectedTestRunner() === undefined
        ? undefined
        : loadEvidenceConfigResult(options.config);
    const text = schedule(need("print-schedule"), loaded?.config.root, loaded?.rootFromConfig);
    return new ToolResult(text, text);
  }
  const { createEvidenceStore } = await import("../evidence/create.ts");
  const store = options.store ?? createEvidenceStore(options.config);
  const all = has("all");
  const selector = has("repo")
    ? need("repo")
    : { worktree: has("worktree") ? need("worktree") : process.cwd() };
  if (command === "metrics") {
    const data = await store.metrics(
      all ? { all: true } : typeof selector === "string" ? { repo: selector } : selector,
    );
    return new ToolResult(data, openMetrics(data));
  }
  const key: { idempotencyKey?: string } = has("idempotency-key")
    ? { idempotencyKey: need("idempotency-key") }
    : {};
  const since: { since?: string } = has("since") ? { since: need("since") } : {};
  const worktree: { worktree?: string } = has("worktree") ? { worktree: need("worktree") } : {};
  const branch: { branch?: string } = has("branch") ? { branch: need("branch") } : {};
  const change: { changeRequest?: string } = has("cr") ? { changeRequest: need("cr") } : {};
  const daysFlag = command === "put" ? "pin-days" : "days";
  const expiry: { days?: number | null } = has("no-expiry")
    ? { days: null }
    : has(daysFlag)
      ? { days: number(daysFlag) }
      : {};
  const maintenance = {
    apply: has("apply"),
    ...(has("max-work-ms") ? { maxWorkMs: number("max-work-ms") } : {}),
  };
  if (command === "prune" || command === "reconcile") {
    const options: PruneOptions = { ...maintenance, ...key };
    if (has("offline")) options.resolver = { mode: "offline" };
    if (has("resolver-cmd")) {
      const argv = json("resolver-cmd");
      if (
        !Array.isArray(argv) ||
        !argv.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0")) ||
        typeof argv[0] !== "string" ||
        argv[0].trim() === ""
      )
        usage("Supply a JSON argv array with an executable for --resolver-cmd.");
      options.resolver = { mode: "command", command: argv };
    }
    const warnings: { code: string; message: string }[] = [];
    const lines: string[] = [];
    function report(repo: string, summary: string, hasMore: boolean, issues: MaintenanceIssue[]) {
      for (const issue of issues) warnings.push({ code: issue.code, message: issue.message });
      lines.push(
        [
          repo,
          maintenance.apply ? "applied" : "report only",
          summary,
          hasMore ? "more work pending" : "complete",
        ].join(", "),
      );
    }
    if (command === "prune") {
      const data = all
        ? await store.prune({ ...options, all: true })
        : await store.openRepo(selector).prune(options);
      for (const r of "repos" in data ? data.repos : [data])
        report(r.repo, r.removedRuns + " runs, " + r.removedBlobs + " blobs", r.hasMore, r.issues);
      return new ToolResult(data, lines.join(" | ") || "No repositories.", null, warnings);
    }
    const data = all
      ? await store.reconcile({ ...maintenance, all: true })
      : await store.openRepo(selector).reconcile(maintenance);
    for (const r of "repos" in data ? data.repos : [data])
      report(
        r.repo,
        r.repairedPointers + " repaired pointers, " + r.removedStages + " stages",
        r.hasMore,
        r.issues,
      );
    return new ToolResult(data, lines.join(" | ") || "No repositories.", null, warnings);
  }
  if (command === "size") {
    const options: SizeOptions = {
      byProducer: has("by-producer"),
      byAgent: has("by-agent"),
      refresh: has("refresh"),
      ...since,
    };
    const data = all
      ? await store.size({ ...options, all: true })
      : await store.openRepo(selector).size(options);
    const rows: string[] = [];
    for (const r of "repos" in data ? data.repos : [data]) {
      rows.push(
        r.repo +
          " " +
          r.runs +
          " runs, " +
          r.logicalBytes +
          " logical bytes, " +
          r.physicalBytes +
          " physical bytes, " +
          r.pinnedBytes +
          " pinned bytes" +
          (r.overCap ? ", over cap" : ""),
      );
      if (r.byProducer) rows.push("producers " + JSON.stringify(r.byProducer));
      if (r.byAgent) rows.push("agents " + JSON.stringify(r.byAgent));
    }
    return new ToolResult(data, rows.join(" | ") || "No repositories.");
  }
  const repo = store.openRepo(selector);
  const [id = "", dest = ""] = paths;
  switch (command) {
    case "put": {
      const options: PutOptions = {
        producer: need("producer"),
        ...key,
        ...worktree,
        ...change,
        actor: {
          agentRunId: has("agent-run-id") ? need("agent-run-id") : undefined,
          sessionId: has("session-id") ? need("session-id") : undefined,
          harness: has("harness") ? need("harness") : undefined,
          role: has("role") ? need("role") : undefined,
        },
      };
      if (has("pr")) options.pr = number("pr");
      if (has("max-bytes")) options.maxBytes = number("max-bytes");
      if (has("base")) options.base = need("base");
      if (has("pin-ref"))
        options.pin = { ref: need("pin-ref"), reason: need("pin-reason"), ...expiry };
      if (has("allow-sensitive")) {
        options.approveSensitive = true;
        options.approvalReason = need("reason");
      }
      if (has("extensions")) {
        const value = json("extensions");
        if (value === null || typeof value !== "object" || Array.isArray(value))
          usage("Supply a JSON object for --extensions.");
        options.extensions = value as Record<string, unknown>;
      }
      const inputs = has("base") || has("worktree") ? paths : paths.map((path) => resolve(path));
      const data = await repo.putFiles(options, inputs);
      return new ToolResult(
        data,
        data.runId + " " + data.directory,
        null,
        data.warnings.map(({ code, message }) => ({ code, message })),
      );
    }
    case "import": {
      const data = await repo.import({
        root: need("root"),
        entries: entries(need("entries")),
        apply: has("apply"),
        ...(has("max-bytes") ? { maxBytes: number("max-bytes") } : {}),
      });
      return new ToolResult(
        data,
        planLines(data),
        null,
        data.warnings.map(({ code, message }) => ({ code, message })),
      );
    }
    case "link": {
      const state = has("state") ? need("state") : undefined;
      if (state !== undefined && state !== "open" && state !== "merged" && state !== "closed")
        usage("Choose open, merged or closed for --state.");
      const data = await repo.linkChangeRequest({
        changeRequest: need("cr"),
        ...branch,
        ...worktree,
        ...key,
        ...(state ? { state } : {}),
        ...(runs.length ? { runIds: runs } : {}),
      });
      return new ToolResult(
        data,
        "Linked " + data.linkedRunIds.length + " runs to " + need("cr") + ".",
      );
    }
    case "list": {
      if (digests.length) {
        const found = await repo.findImports(digests);
        return new ToolResult(found, importLines(found));
      }
      const data = await repo.query({
        ...change,
        ...worktree,
        ...branch,
        ...since,
        ...(has("commit") ? { commit: need("commit") } : {}),
        ...(has("producer") ? { producer: need("producer") } : {}),
        ...(has("agent-run-id") ? { agentRunId: need("agent-run-id") } : {}),
        ...(has("pinned") ? { pinned: true } : {}),
        ...(has("limit") ? { limit: number("limit") } : {}),
        ...(has("cursor") ? { cursor: need("cursor") } : {}),
      });
      const rows = data.runs.map((r) => [r.runId, r.producer, r.logicalBytes + " bytes"].join(" "));
      if (data.nextCursor !== null) rows.push("Next page with --cursor " + data.nextCursor);
      return new ToolResult(data, rows.join(" | ") || "No runs.");
    }
    case "verify": {
      if (has("full")) {
        const result = await repo.verifyRun(id);
        return new ToolResult(
          result,
          result.ok
            ? id + " verified " + result.summary.fileCount + " files, set " + result.setDigest
            : "Full verification failed.",
          result.ok
            ? null
            : new ToolError(
                "EVIDENCE_INVALID_RUN",
                "Full verification failed: " + result.issues.map((i) => i.reason).join(", ") + ".",
                "Restore a trusted backup or regenerate the run.",
              ),
        );
      }
      const data = await repo.verify(id);
      return new ToolResult(
        data,
        id + " verified " + data.checkedFiles + " files.",
        data.valid
          ? null
          : new ToolError(
              "EVIDENCE_INVALID_RUN",
              "Failed verification for " + id + ".",
              "Restore the affected files from a trusted backup or regenerate the run.",
            ),
      );
    }
    case "extract":
      await repo.extract(id, dest);
      return new ToolResult(null, "Extracted " + id + " to " + dest + ".");
    case "pin": {
      const data = await repo.pin({
        runIds: paths,
        ref: need("ref"),
        reason: need("reason"),
        ...expiry,
        ...key,
        ...(has("created-by") ? { createdBy: need("created-by") } : {}),
      });
      return new ToolResult(data, data.pinId);
    }
    case "unpin":
      return new ToolResult(await repo.unpin(id, key), "Removed pin " + id + ".");
    default:
      return usage("Expected an evidence command.");
  }
}
