import { parsePrEventFilterArgs } from "../pr-event-filter/args.ts";
import { errorToToolResult, outcomeToToolResult } from "../pr-event-filter/classify.ts";
import { filterStdinEvents } from "../pr-event-filter/stdin.ts";
import type { PrEventFilterDeps } from "../pr-event-filter/types.ts";
import { waitForPrEvents } from "../pr-event-filter/wait.ts";
import { ToolError, type ToolResult } from "../shared/output.ts";

export const schema = {
  name: "pr-event-filter",
  description:
    "Filter GitHub PR CloudEvents from gh event listen (30m default safety timeout for all live waits; queue ejection has no dedicated event) or stdin JSONL until a terminal/actionable state.",
  commands: [] as string[],
  flags: [
    "--pr URL",
    "--stdin",
    "--input -",
    "--until MODE",
    "--head SHA",
    "--timeout DURATION",
    "--help",
    "--json",
  ],
};

export const codes: ReadonlyMap<string, string> = new Map<string, string>();

export async function runPrEventFilter(
  args: readonly string[],
  deps?: PrEventFilterDeps,
): Promise<ToolResult> {
  try {
    const options = parsePrEventFilterArgs(args);
    const payload =
      options.mode === "stdin"
        ? await filterStdinEvents(options, deps)
        : await waitForPrEvents(options, deps);
    return outcomeToToolResult(payload);
  } catch (error) {
    if (error instanceof ToolError) return errorToToolResult(error);
    throw error;
  }
}

export function run(args: string[]): Promise<ToolResult> {
  return runPrEventFilter(args);
}
