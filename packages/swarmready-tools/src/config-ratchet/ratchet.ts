import { posix } from "node:path";
import { parseArgs } from "node:util";

import { sanitizeLegacyLine, ToolError, ToolResult } from "../shared/output.ts";
import { describe, regressions, type Change } from "./compare.ts";
import { canonicalJson, loadConfig, parseObject, repositoryPath, type Config } from "./config.ts";
import { externalIgnores } from "./external-ignores.ts";
import {
  addedFragments,
  changedPaths,
  emptyTree,
  nestedConfigs,
  readBlob,
  repositoryRoot,
  revisions,
} from "./git.ts";
import { errorLine, jsonLine, redactedUrl, redactJson, redactUrls } from "./text.ts";

const name = "swarmready-config-ratchet";
const usage = `Usage: ${name} --base <target-ref> [--config <repo-relative-json-path>]`;
const help = `Run ${name} --help for options.`;

interface Applied {
  fragment: unknown;
  change: unknown;
  reason: unknown;
}

interface Regression {
  config: unknown;
  change: unknown;
  description: string;
  exceptionDirectory: unknown;
}

class UsageError extends Error {}

/** What the run found so far. Human lines and JSON data carry no URL credentials. */
class Report {
  readonly applied: Applied[] = [];
  readonly regressions: Regression[] = [];
  readonly stdout: string[] = [];
  readonly stderr: string[] = [];

  apply(fragment: string, change: unknown[], reason: string): void {
    this.applied.push({
      fragment: redactUrls(fragment),
      change: redacted(change),
      reason: redactUrls(reason),
    });
    this.stdout.push(
      jsonLine(
        `${name}: applied ${JSON.stringify(fragment)}: ${canonicalJson({ change, reason })}`,
      ),
    );
  }

  regress(config: string, directory: string, change: Change): void {
    this.regressions.push({
      config: redactUrls(config),
      change: redacted(change),
      description: jsonLine(describe(change)),
      exceptionDirectory: redactUrls(directory),
    });
    const line = jsonLine(
      `${JSON.stringify(config)}: ${name}: ${describe(change)}. Restore the policy or put the exception in reviewed configuration by adding a new .json file under ${JSON.stringify(directory)}. Replace "..." with your reason in ${canonicalJson({ change, reason: "..." })}`,
    );
    this.stderr.push(
      line.includes(redactedUrl)
        ? `${line} and each ${redactedUrl} with the URL from the config`
        : line,
    );
  }
}

function redacted(value: unknown): unknown {
  return JSON.parse(redactJson(canonicalJson(value))) as unknown;
}

function applyExceptions(
  directory: string,
  changes: Map<string, Change>,
  base: string,
  head: string,
  report: Report,
): void {
  for (const file of addedFragments(base, head, directory)) {
    const fragment = parseObject(readBlob(head, file) ?? "", file);
    const change = fragment["change"];
    const reason = fragment["reason"];
    if (!Array.isArray(change) || typeof reason !== "string" || reason.trim() === "") {
      throw new Error(
        `${JSON.stringify(file)} must contain a change array and provide a nonempty reason. Update or remove this exception fragment.`,
      );
    }
    if (changes.delete(canonicalJson(change))) report.apply(file, change as unknown[], reason);
  }
}

function reportRegressions(
  config: string,
  changes: Map<string, Change>,
  base: string,
  head: string,
  report: Report,
): void {
  const directory = `.swarmready/config-ratchet/${config}/`;
  applyExceptions(directory, changes, base, head, report);
  for (const key of [...changes.keys()].sort()) {
    const change = changes.get(key);
    if (change !== undefined) report.regress(config, directory, change);
  }
}

type Load = (file: string) => Config | undefined;

function snapshot(commit: string): Load {
  const cache = new Map<string, Config>();
  return (file: string): Config | undefined => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    const source = readBlob(commit, file);
    return source === undefined ? undefined : loadConfig(commit, file, source, cache);
  };
}

type NestedConfig = { file: string; config: Config };
type Nested = Map<string, NestedConfig>;

function loadNested(paths: string[], load: Load, tolerateInvalid: boolean): Nested {
  const files = new Map<string, string | undefined>();
  for (const file of paths) {
    const directory = posix.dirname(file);
    if (files.has(directory)) {
      if (!tolerateInvalid) {
        throw new Error(
          `Both ${JSON.stringify(`${directory}/.oxlintrc.json`)} and ${JSON.stringify(`${directory}/.oxlintrc.jsonc`)} exist at HEAD. Keep one config file per directory.`,
        );
      }
      files.set(directory, undefined);
    } else {
      files.set(directory, file);
    }
  }
  const configs: Nested = new Map<string, NestedConfig>();
  for (const [directory, file] of files) {
    if (file === undefined) continue;
    try {
      const config = load(file);
      if (config !== undefined) configs.set(directory, { file, config });
    } catch (error) {
      if (!tolerateInvalid) throw error;
    }
  }
  return configs;
}

function applicableConfig(configs: Nested, directory: string, root: Config): Config {
  for (let path = directory; path !== "."; path = posix.dirname(path)) {
    const entry = configs.get(path);
    if (entry !== undefined) return entry.config;
  }
  return root;
}

function ratchet(baseRef: string, config: string, report: Report): void {
  process.chdir(repositoryRoot());
  const { base, head } = revisions(baseRef);
  const loadHead = snapshot(head);
  const newRoot = loadHead(config);
  if (newRoot === undefined) {
    throw new Error(
      `${JSON.stringify(config)} is missing at HEAD. Restore the tracked Oxlint config or correct --config.`,
    );
  }
  const empty = emptyTree();
  const after = loadNested(nestedConfigs(empty, head), loadHead, false);
  const changed = changedPaths(base, head);
  for (const [file, changes] of externalIgnores(base, head, changed)) {
    reportRegressions(file, changes, base, head, report);
  }
  // With no changes to configs, extends targets, or fragments, validating HEAD is sufficient.
  if (![...changed].some((file) => file.endsWith(".json") || file.endsWith(".jsonc"))) return;

  const loadBase = snapshot(base);
  const oldRoot = loadBase(config);
  const before = loadNested(nestedConfigs(empty, base), loadBase, true);
  if (oldRoot !== undefined) {
    reportRegressions(config, regressions(oldRoot, newRoot, "root"), base, head, report);
  }
  const directories = new Set<string>([...before.keys(), ...after.keys()]);
  for (const directory of [...directories].sort()) {
    const file = after.get(directory)?.file ?? before.get(directory)?.file;
    if (file === undefined || file === config) continue;
    const previous = applicableConfig(before, directory, oldRoot ?? newRoot);
    const current = applicableConfig(after, directory, newRoot);
    reportRegressions(file, regressions(previous, current, "nested"), base, head, report);
  }
}

function parse(args: string[]): { base: string; config: string } | undefined {
  let base: string | undefined;
  let config: string;
  try {
    const { values } = parseArgs({
      args,
      options: {
        base: { type: "string" },
        config: { type: "string", default: ".oxlintrc.json" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help === true) return undefined;
    base = values.base;
    config = values.config;
  } catch (error) {
    // Node quotes the raw argument, so redact the whole message.
    throw new UsageError(redactUrls(error instanceof Error ? error.message : String(error)));
  }
  if (base === undefined || base === "") throw new UsageError(usage);
  return { base, config: repositoryPath(config) };
}

export function runConfigRatchet(args: string[]): ToolResult {
  const report = new Report();
  let failure: ToolError | null = null;
  try {
    const options = parse(args);
    if (options === undefined) return new ToolResult({ usage }, usage);
    ratchet(options.base, options.config, report);
  } catch (error) {
    // Sanitize the detail alone, so a redaction keeps the help hint.
    const detail = sanitizeLegacyLine(
      errorLine(error instanceof Error ? error.message : String(error)),
    );
    const code = error instanceof UsageError ? "CONFIG_RATCHET_USAGE" : "CONFIG_RATCHET_CONFIG";
    failure = new ToolError(code, detail, help);
    report.stderr.push(`${name}: ${detail} ${help}`);
  }
  const count = report.regressions.length;
  if (failure === null && count > 0) {
    failure = new ToolError(
      "CONFIG_RATCHET_REGRESSION",
      `${count} unapproved Oxlint policy ${count === 1 ? "regression" : "regressions"}.`,
      "For each data.regressions entry, restore the policy or add a new .json file with its change and your reason under its exceptionDirectory.",
    );
  }
  return new ToolResult(
    { regressions: report.regressions, applied: report.applied },
    report.stdout.length === 0 ? null : report.stdout.join("\n"),
    failure,
    [],
    {
      stderr: report.stderr,
      exitCode: failure === null ? 0 : failure.code === "CONFIG_RATCHET_REGRESSION" ? 1 : 2,
    },
  );
}
