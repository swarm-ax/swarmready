import { createHash } from "node:crypto";
import { basename } from "node:path";

// Split on ASCII delimiters before decoding. Invalid values are display-only.
function decode(raw: string) {
  const bytes = Buffer.from(raw, "latin1");
  const value = bytes.toString("utf8");
  const valid = Buffer.from(value).equals(bytes);
  return { valid, value: valid ? value : "bytes:" + bytes.toString("hex") };
}

// Git writes each record in this order: worktree, then bare or HEAD, then an
// optional detached or branch line, then optional locked and prunable lines.
const grammar = [
  /^worktree \//u,
  /^(?:bare|HEAD (?:[0-9a-f]{40}|[0-9a-f]{64}))$/u,
  /^(?:detached$|branch .)/su,
  /^locked(?:$| .)/su,
  /^prunable ./su,
];
function invalid(): never {
  throw new Error("Invalid Git worktree registration");
}
function record(fields: string[], primary: boolean): string[] {
  const slots: (string | undefined)[] = [];
  let at = 0;
  for (const pattern of grammar) {
    const field = fields[at];
    const match = field !== undefined && pattern.test(field);
    slots.push(match ? field : undefined);
    if (match) at++;
  }
  const [path, head, ref, locked, prunable] = slots;
  if (
    at !== fields.length ||
    path === undefined ||
    head === undefined ||
    // Git lists only the primary checkout as bare, without a ref line, and
    // never locks or prunes it.
    (head === "bare" && (!primary || ref !== undefined)) ||
    (primary && (locked !== undefined || prunable !== undefined))
  )
    invalid();
  return fields;
}

// Identity checks need every registration, so a truncated or malformed
// listing fails discovery instead of dropping entries.
export function registrations(bytes: Buffer): Registration[] {
  const listing = bytes.toString("latin1");
  if (!listing.endsWith("\0\0")) throw new Error("Incomplete Git worktree list");
  // An empty field ends a record. A lost or extra NUL breaks the grammar.
  const records: string[][] = [];
  let current: string[] = [];
  for (const field of listing.slice(0, -1).split("\0"))
    if (field !== "") current.push(field);
    else if (current.length === 0) invalid();
    else {
      records.push(current);
      current = [];
    }
  const names = new Map<string, number>();
  const entries = records
    .map((fields, index) => record(fields, index === 0))
    .map(([first = "", ...fields], index) => {
      const raw = first.slice(9);
      const path = decode(raw);
      const name = decode(basename(raw)).value;
      names.set(name, (names.get(name) ?? 0) + 1);
      const branch = decode(
        fields.find((f) => f.startsWith("branch refs/heads/"))?.slice(18) ?? "",
      );
      return {
        raw,
        name,
        path: path.value,
        branch: branch.value || null,
        head: fields.find((f) => f.startsWith("HEAD "))?.slice(5) ?? "",
        primary: index === 0,
        pathValid: path.valid,
        valid: path.valid && branch.valid,
        locked: fields.some((f) => f === "locked" || f.startsWith("locked ")),
        prunable: fields.some((f) => f === "prunable" || f.startsWith("prunable ")),
      };
    });
  const issued = new Set<string>();
  return entries.map(({ name, ...entry }, index) => {
    if (names.get(name) === 1) return { ...entry, id: name };
    const base =
      name +
      "~" +
      createHash("sha256").update(Buffer.from(entry.raw, "latin1")).digest("hex").slice(0, 12);
    // A repeated path produces the same hash. Its position in this listing
    // keeps display IDs unique while every unmodified name stays reserved.
    let id = base;
    for (let ordinal = index + 1; names.has(id) || issued.has(id); ordinal++)
      id = base + "~" + ordinal;
    issued.add(id);
    return { ...entry, id };
  });
}
export function isDetachedLinked(entry: Registration): boolean {
  return entry.branch === null && !entry.primary;
}

export interface Registration {
  id: string;
  path: string;
  // Registered path bytes, one latin1 character per byte.
  raw: string;
  branch: string | null;
  head: string;
  primary: boolean;
  pathValid: boolean;
  valid: boolean;
  locked: boolean;
  prunable: boolean;
}
