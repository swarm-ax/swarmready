import { isAbsolute, resolve } from "node:path";

import { shellQuote, type Warning } from "../shared/output.ts";
import { missingSeam, platformSeams } from "./platform.ts";
import {
  runRetire,
  type CandidateReleaseConfig,
  type DiscardConfirmation,
  type ExecuteRetireOptions,
  type ParsedRetireArgs,
  type RetireRow,
  type RetireRuntimeOverrides,
} from "./retire-run.ts";
import {
  currentRuntime,
  describeRuntime,
  minimumNode,
  supportedRuntime,
  type RuntimeFacts,
} from "./runtime.ts";

export type {
  CandidateReleaseConfig,
  DiscardConfirmation,
  ExecuteRetireOptions,
  ParsedRetireArgs,
  RetireRow,
  RetireRuntimeOverrides,
};

export interface RetireResult {
  readonly configuredPreview?: boolean;
  readonly rows: readonly RetireRow[];
  readonly warnings: readonly Warning[];
}

export interface RetireEnvironment {
  readonly platform: NodeJS.Platform;
  readonly runtime: RuntimeFacts;
  readonly execPath: string;
  readonly cwd: string;
  // The running CLI script, for runtimes that run dist/cli.js.
  readonly script: string | undefined;
  // Set by the launcher when it routes retire to the native build.
  readonly packageRoot: string | undefined;
  readonly launcherNode: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

export function retireEnvironment(): RetireEnvironment {
  return {
    platform: process.platform,
    runtime: currentRuntime(),
    execPath: process.execPath,
    cwd: process.cwd(),
    script: process.argv[1],
    packageRoot: process.env.SWARMREADY_PACKAGE_ROOT,
    launcherNode: process.env.SWARMREADY_LAUNCHER_NODE,
    env: process.env,
  };
}

const usable = (path: string | undefined): path is string =>
  path !== undefined && isAbsolute(path) && !/\p{Cc}/u.test(path);

// Scan every token, because boolean flags such as --apply take no value.
// The first well-formed --repo-dir before any -- names the repository.
function repoOf(args: readonly string[], cwd: string): string {
  for (let i = 0; i < args.length && args[i] !== "--"; i++)
    if (args[i] === "--repo-dir") {
      const value = args[i + 1];
      if (value !== undefined && value !== "" && !value.startsWith("--"))
        return resolve(cwd, value);
    }
  return cwd;
}

function inventoryNext(repo: string): string {
  return "swarmready worktree inventory --repo-dir " + shellQuote(repo) + " --json";
}

// The Node.js script this command should run under. The native build learns
// the package root from the launcher; other runtimes run the script itself.
function cliScript(env: RetireEnvironment): string | undefined {
  if (env.runtime.argv0 === "scriptc")
    return usable(env.packageRoot) ? env.packageRoot + "/dist/cli.js" : undefined;
  return usable(env.script) ? env.script : undefined;
}

// Node runs retire through the script with the binary in SWARMREADY_NODE.
// The command never names the runtime that failed, so it cannot loop.
export const nodeVariable = '"${SWARMREADY_NODE:?Node.js ' + minimumNode + ' or later}"';

function runtimeRow(env: RetireEnvironment, args: readonly string[], json: boolean): RetireRow {
  const printable = (text: string) => text.replace(/\p{Cc}/gu, "?");
  let found = describeRuntime(env.runtime) + " at " + printable(env.execPath);
  if (env.runtime.argv0 === "scriptc" && env.launcherNode !== undefined)
    found += "; node on PATH: " + (env.launcherNode === "" ? "none" : printable(env.launcherNode));
  const script = cliScript(env);
  const repo = repoOf(args, env.cwd);
  const message =
    "worktree retire needs Node.js " + minimumNode + " or later; found " + found + ".";
  if (script === undefined)
    return {
      verdict: "keep",
      reason: "runtime-unsupported",
      message: message + " Run the package's dist/cli.js with Node.js to retire.",
      next: inventoryNext(repo),
    };
  const original = [...args, ...(json ? ["--json"] : [])].map(shellQuote);
  return {
    verdict: "keep",
    reason: "runtime-unsupported",
    message: message + " Set SWARMREADY_NODE to a Node.js " + minimumNode + " or later binary.",
    next: [nodeVariable, shellQuote(script), "worktree", "retire", ...original].join(" "),
  };
}

// Step 1.1 platform/runtime gate. Only Linux under Node.js >=22.17.0 loads
// the Node-only retirement orchestrator (retire-run.ts).
export async function retire(
  args: readonly string[],
  json: boolean,
  env: RetireEnvironment = retireEnvironment(),
  overrides?: RetireRuntimeOverrides,
): Promise<RetireResult> {
  const seams = platformSeams(env.platform);
  const repo = repoOf(args, env.cwd);
  if (missingSeam(seams) === "platform-unsupported") {
    return {
      rows: [
        {
          verdict: "keep",
          reason: "platform-unsupported",
          message: "worktree retire runs only on Linux; this is " + env.platform + ".",
          next: inventoryNext(repo),
        },
      ],
      warnings: [],
    };
  }
  if (!supportedRuntime(env.runtime)) {
    return {
      rows: [runtimeRow(env, args, json)],
      warnings: [],
    };
  }
  return runRetire(args, json, env, overrides);
}
