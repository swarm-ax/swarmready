import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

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
  return [...keys].filter(([id]) => values.has(id)).map(([, loc]) => loc);
}

export async function checkMapIteration(
  compiler: string,
  dir: string,
  entry: string,
  flags: string[],
): Promise<string[]> {
  const scratch = mkdtempSync(join(tmpdir(), "sr-ir-"));
  try {
    const output = join(scratch, "entry.json");
    const args = ["build", entry, ...flags, "--emit", "ir", "-o", output];
    const result = await runCommandAsync(compiler, args, dir, 600_000);
    if (result.status !== 0)
      throw new Error(
        result.timedOut ? "compiler timed out" : result.stderr.trim() || "build failed",
      );
    return mapLoops(readFileSync(output, "utf8")).map(({ file, start }) => {
      const prefix = readFileSync(file, "utf8").slice(0, start);
      const position = [
        relative(dir, file),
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
      entry +
        ": cannot check Map iteration. Run pnpm rebuild scriptc and pnpm check:native. " +
        String(error).split("\n")[0],
    ];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
