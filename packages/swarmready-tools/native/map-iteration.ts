import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { runCommandAsync } from "../../../tools/git.ts";

// IR contract from swarm-ax/agent-orchestration#2314. Remove once scriptc#5798
// gives exact results for both reproducers in release and speed builds.
type IrFunction = {
  name: string;
  params?: { name: string; type?: { kind: string } }[];
  body: unknown[];
};

function generatedHelper(fn: IrFunction): boolean {
  // A quoted method can match the name, but its receiver is an object.
  const first = fn.params?.[0];
  if (first?.type?.kind !== "map") return false;
  if (first.name === "coll" && fn.params?.length === 1)
    return /^%coll\.iter\.[a-f0-9]{12}$/u.test(fn.name);
  return first.name === "m"
    ? /^%map\.(?:entries|keys|values|forEach)\.[a-f0-9]{12}$/u.test(fn.name)
    : first.name === "source" && /^%collection\.ingest\.[a-f0-9]{12}$/u.test(fn.name);
}

type Location = { file: string; start: number; end: number };

export function mapLoops(json: string): Location[] {
  const ir = JSON.parse(json) as { irVersion: number; functions: IrFunction[] };
  if (ir.irVersion !== 17 || !Array.isArray(ir.functions) || !ir.functions.length)
    throw new Error("expected scriptc 0.5.2 IR version 17 with functions");
  const keys = new Map<string, Location>();
  const values = new Set<string>();

  function visit(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    const node = value as { kind?: string; method?: string; loc?: Location };
    if (
      node.kind === "mapIntrinsic" &&
      (node.method === "iterKey" || node.method === "iterValue")
    ) {
      const loc = node.loc;
      if (
        typeof loc?.file !== "string" ||
        loc.file === "" ||
        !Number.isInteger(loc.start) ||
        !Number.isInteger(loc.end)
      )
        throw new Error("missing Map iterator location");
      const id = JSON.stringify([loc.file, loc.start, loc.end]);
      if (node.method === "iterKey") keys.set(id, loc);
      else values.add(id);
    }
    for (const child of Object.values(value)) visit(child);
  }

  for (const fn of ir.functions) {
    if (!Array.isArray(fn.body)) throw new Error("missing IR function body");
    if (!generatedHelper(fn)) visit(fn.body);
  }
  return [...keys]
    .filter(([id]) => values.has(id))
    .map(([, loc]) => loc)
    .sort((a, b) =>
      a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start || a.end - b.end,
    );
}

export async function checkMapIteration(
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
    const loops = mapLoops(readFileSync(output, "utf8"));
    action = "Check source paths in the IR from " + command;
    return loops.map(({ file, start, end }) => {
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
      return (
        position.join(":") +
        ": direct Map entry iteration can corrupt optimized results (scriptc#5798). Iterate map.values(), map.keys() with map.get(), or Array.from(map)."
      );
    });
  } catch (error) {
    return [
      entry + ": cannot check Map iteration. " + String(error).split(/\r?\n/u)[0] + ". " + action,
    ];
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}
