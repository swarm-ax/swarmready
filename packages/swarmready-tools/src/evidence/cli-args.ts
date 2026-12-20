import { ToolError } from "../shared/output.ts";

const commands = new Map([
  [
    "put",
    "repo producer worktree base cr pr agent-run-id session-id harness role extensions max-bytes idempotency-key pin-ref pin-reason pin-days no-expiry allow-sensitive reason",
  ],
  ["import", "repo root entries apply max-bytes"],
  ["link", "repo cr state branch worktree run idempotency-key"],
  [
    "list",
    "repo cr branch worktree commit producer agent-run-id since pinned limit cursor source-digest",
  ],
  ["verify", "repo full"],
  ["extract", "repo"],
  ["pin", "repo ref reason created-by days no-expiry idempotency-key"],
  ["unpin", "repo idempotency-key"],
  ["size", "repo all by-producer by-agent since refresh"],
  ["metrics", "repo all"],
  ["prune", "repo all apply resolver-cmd offline max-work-ms idempotency-key print-schedule"],
  ["reconcile", "repo all apply max-work-ms"],
  ["init", "print-agents-md"],
  ["schema", ""],
]);
const switches = new Set(
  "full no-expiry allow-sensitive pinned all by-producer by-agent refresh apply offline print-agents-md".split(
    " ",
  ),
);
export const schema = {
  name: "evidence",
  description: "Store, verify and maintain local evidence.",
  commands: [...commands.keys()],
  flags: [
    ...new Set([
      "--help",
      "--json",
      ...[...commands.values()]
        .join(" ")
        .trim()
        .split(" ")
        .map((name) => "--" + name),
    ]),
  ],
};

export function usage(message: string): never {
  throw new ToolError(
    "EVIDENCE_USAGE",
    message,
    "Run swarmready help evidence --json for commands and flags.",
  );
}

interface Arguments {
  command: string;
  paths: string[];
  runs: string[];
  /** Every --source-digest value, split on commas. */
  digests: string[];
  has: (key: string) => boolean;
  need: (key: string) => string;
  number: (key: string) => number;
  json: (key: string) => unknown;
}

export function parse([command = "", ...args]: string[]): Arguments {
  const allowed = commands.get(command)?.split(" ");
  if (!allowed) usage("Expected an evidence command.");
  const values = new Map<string, string>();
  const paths: string[] = [];
  const runs: string[] = [];
  const digests: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) {
      if (!arg) usage("Expected a nonempty argument.");
      paths.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (!arg.startsWith("--") || !key || !allowed.includes(key))
      usage("Unknown flag " + arg + " for " + command + ".");
    if (values.has(key) && key !== "run" && key !== "source-digest") usage("Repeated " + arg + ".");
    const value = switches.has(key) ? "true" : args[++i];
    if (value === undefined || value === "" || value.startsWith("--"))
      usage("Supply a value for " + arg + ".");
    values.set(key, value);
    if (key === "source-digest") {
      const parts = value.split(",");
      if (parts.includes("")) usage("Supply a value for each digest in " + arg + ".");
      digests.push(...parts);
    }
    if (key === "run") {
      runs.push(value);
      while (args[i + 1] !== undefined && args[i + 1]?.startsWith("-") === false)
        runs.push(args[++i] ?? "");
    }
  }
  function has(key: string) {
    return values.has(key);
  }
  function need(key: string) {
    return values.get(key) ?? usage("Supply --" + key + ".");
  }
  function number(key: string) {
    const value = need(key);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))
      usage("Supply whole numbers for --" + key + ".");
    return Number(value);
  }
  function json(key: string): unknown {
    try {
      return JSON.parse(need(key)) as unknown;
    } catch {
      return usage("Supply JSON for --" + key + ".");
    }
  }
  for (const [first, second] of [
    ["repo", "all"],
    ["cr", "pr"],
    ["days", "no-expiry"],
    ["pin-days", "no-expiry"],
    ["resolver-cmd", "offline"],
  ] as const)
    if (has(first) && has(second)) usage("Choose either --" + first + " or --" + second + ".");
  const count = command === "extract" ? 2 : command === "verify" || command === "unpin" ? 1 : 0;
  if (command === "put" || command === "pin") {
    if (!paths.length)
      usage(command === "put" ? "Supply at least one file path." : "Supply at least one run ID.");
  } else if (paths.length !== count)
    usage(command + " expects " + count + " positional arguments.");
  if (command === "put") {
    need("producer");
    if (has("allow-sensitive") !== has("reason")) usage("Pair --allow-sensitive with --reason.");
    if (has("pin-ref") || has("pin-reason") || has("pin-days") || has("no-expiry")) {
      need("pin-ref");
      need("pin-reason");
    }
  }
  if (command === "pin") {
    need("ref");
    need("reason");
  }
  if (command === "link") need("cr");
  if (command === "import") {
    need("root");
    need("entries");
  }
  if (digests.length && [...values.keys()].some((key) => key !== "repo" && key !== "source-digest"))
    usage("Use --source-digest only with --repo.");
  if (command === "init") need("print-agents-md");
  if (has("print-schedule") && values.size !== 1)
    usage("Use --print-schedule alone or with --json.");
  return { command, has, need, number, json, paths, runs, digests };
}
