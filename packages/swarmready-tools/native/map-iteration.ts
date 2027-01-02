// IR contract from swarm-ax/agent-orchestration#2314. Remove once scriptc#5798
// gives exact results for both reproducers in release and speed builds.
export type IrFunction = {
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

export type Location = { file: string; start: number; end: number };

export function mapLoops(functions: IrFunction[]): Location[] {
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

  for (const fn of functions) if (!generatedHelper(fn)) visit(fn.body);
  return [...keys]
    .filter(([id]) => values.has(id))
    .map(([, loc]) => loc)
    .sort((a, b) =>
      a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start || a.end - b.end,
    );
}
