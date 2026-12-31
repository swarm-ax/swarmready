import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { runCommandAsync } from "../../../tools/git.ts";
import { mapLoops } from "./map-iteration.ts";
import { unionRetypeCollisions, type UnionRetypeIr } from "./union-retype.ts";

const mapMessage =
  "direct Map entry iteration can corrupt optimized results (scriptc#5798). Iterate map.values(), map.keys() with map.get(), or Array.from(map).";
const unionMessage =
  "scriptc unionRetype can select the wrong discriminated union arm. Collapse the result to a single record shape.";

export function parseIr(json: string): UnionRetypeIr {
  const ir = JSON.parse(json) as UnionRetypeIr & { irVersion: number };
  if (ir.irVersion !== 17 || !Array.isArray(ir.functions) || !ir.functions.length)
    throw new Error("expected scriptc 0.5.2 IR version 17 with functions");
  for (const fn of ir.functions)
    if (!Array.isArray(fn.body)) throw new Error("missing IR function body");
  return ir;
}

export async function checkNativeIr(
  compiler: string,
  dir: string,
  entry: string,
  flags: string[],
  sources = new Map<string, string>(),
  timeout = 600_000,
): Promise<string[]> {
  const command =
    "pnpm --filter @swarm-ax/swarmready-tools exec scriptc build " +
    [entry, ...flags, "--emit", "ir"].join(" ");
  let scratch: string | undefined;
  let action = "Check TMPDIR permissions and free space, then run pnpm check:native.";
  try {
    scratch = mkdtempSync(join(tmpdir(), "sr-ir-"));
    const output = join(scratch, "entry.json");
    const args = ["build", entry, ...flags, "--emit", "ir", "-o", output];
    action = "Inspect compiler diagnostics with " + command;
    const result = await runCommandAsync(compiler, args, dir, timeout);
    if (result.timedOut) {
      action = "Check compiler load and retry pnpm check:native.";
      throw new Error("IR emission exceeded " + timeout + " ms");
    }
    if (result.status !== 0)
      throw new Error(result.stderr.trim() || result.stdout.trim() || "exit " + result.status);
    action = "Verify the pinned compiler IR with " + command;
    const ir = parseIr(readFileSync(output, "utf8"));
    const findings = [
      ...mapLoops(ir.functions).map((loc) => ({ loc, message: mapMessage })),
      ...unionRetypeCollisions(ir).map((loc) => ({ loc, message: unionMessage })),
    ];
    action = "Check source paths in the IR from " + command;
    return findings.map(({ loc: { file, start, end }, message }) => {
      const path = resolve(dir, file);
      const source = sources.get(path) ?? readFileSync(path, "utf8");
      sources.set(path, source);
      if (start < 0 || end <= start || end > source.length)
        throw new Error("invalid span for " + file);
      const prefix = source.slice(0, start);
      const position = [
        relative(dir, path),
        prefix.split("\n").length,
        start - prefix.lastIndexOf("\n"),
      ];
      return position.join(":") + ": " + message;
    });
  } catch (error) {
    return [
      entry + ": cannot check native IR. " + String(error).split(/\r?\n/u)[0] + ". " + action,
    ];
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}
