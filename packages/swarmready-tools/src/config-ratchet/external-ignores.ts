import { posix } from "node:path";

import { onlyRemovesIgnores, type Change } from "./compare.ts";
import { canonicalJson, object, parseObject } from "./config.ts";
import { readTreeBlob, treeEntries, type TreeEntry } from "./git.ts";

const manifest = "package.json";
const defaultIgnore = ".eslintignore";
const flag = /^--(ignore-path|ignore-pattern|no-ignore|disable-nested-config)(?:=(.*))?$/su;
const separator = /^[;&|()<>\n]$/u;

type Flag = { name: string; value: string | null; count: number };
type Flags = Map<string, Flag>;

function patternChanges(base: string[], head: string[]) {
  const known = new Set(base);
  const added = new Set(head.filter((pattern) => !known.has(pattern)));
  const remaining = head.filter((pattern) => known.has(pattern));
  return { added, orderChanged: !onlyRemovesIgnores(base, remaining) };
}

function ignoreLines(entry: TreeEntry | undefined, path: string): string[] {
  const source = entry?.mode === "120000" ? "" : (readTreeBlob(entry, path) ?? "");
  return source
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .map((line) => (line.endsWith("\\ ") ? line : line.trimEnd()))
    .filter((line) => line !== "" && !line.startsWith("#"));
}

function shellWord(token: string): string {
  return token.replaceAll(
    /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/gu,
    (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
      single ?? double?.replaceAll(/\\([$\x60"\\])/gu, "$1") ?? escaped ?? "",
  );
}

// Read literal words without assigning them to individual shell commands.
function scriptWords(script: string): string[] {
  const source = script.replaceAll(/\\\r?\n/gu, "");
  const tokens =
    /#[^\r\n]*|[;&|()<>\n]|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;&|()<>'"\\])+/gu;
  return [...source.matchAll(tokens)]
    .filter(([token]) => !token.startsWith("#"))
    .map(([token]) => token);
}

function* ignoreFlags(script: string): Generator<[name: string, value: string | null]> {
  const words = scriptWords(script);
  for (let index = 0; index < words.length; index++) {
    const [, kind, attached] = flag.exec(shellWord(words[index] ?? "")) ?? [];
    if (kind === undefined) continue;
    const name = "--" + kind;
    if (kind === "no-ignore" || kind === "disable-nested-config") {
      yield [name, attached ?? null];
      continue;
    }
    if (attached !== undefined) {
      yield [name, attached];
      continue;
    }
    const next = words[index + 1];
    if (next === undefined || separator.test(next)) continue;
    yield [name, shellWord(next)];
    index++;
  }
}

function scriptFlags(entry: TreeEntry | undefined, strict: boolean): Flags {
  const result: Flags = new Map<string, Flag>();
  try {
    const source = readTreeBlob(entry, manifest);
    if (source === undefined) return result;
    const scripts = parseObject(source, manifest)["scripts"];
    if (!object(scripts)) return result;
    for (const script of Object.values(scripts)) {
      if (typeof script !== "string") continue;
      for (const [name, value] of ignoreFlags(script)) {
        const key = canonicalJson([name, value]);
        const count = (result.get(key)?.count ?? 0) + 1;
        result.set(key, { name, value, count });
      }
    }
  } catch (error) {
    if (strict) throw error;
  }
  return result;
}

function flagChanges(before: Flags, after: Flags): Change[] {
  const changes: Change[] = [];
  const flags: Flags = new Map<string, Flag>();
  for (const [key, entry] of Array.from(before)) flags.set(key, entry);
  for (const [key, entry] of Array.from(after)) flags.set(key, entry);
  for (const [key, flag] of Array.from(flags)) {
    const { name, value } = flag;
    const previous = before.get(key)?.count ?? 0;
    const current = after.get(key)?.count ?? 0;
    if (current > previous) changes.push(["lint-flag-added", name, value]);
    if (current < previous) changes.push(["lint-flag-removed", name, value]);
  }
  return changes;
}

function ignoreMatcher(flags: Iterable<Flag>) {
  const names = new Set([defaultIgnore]);
  const literalPaths = new Set<string>();
  for (const { name, value } of flags) {
    if (name !== "--ignore-path" || value === null || posix.isAbsolute(value)) continue;
    const file = posix.normalize(value);
    if (file === ".." || file.startsWith("../")) continue;
    if (value.includes("/")) literalPaths.add(file);
    else names.add(file);
  }
  return (file: string) => names.has(posix.basename(file)) || literalPaths.has(file);
}

function changesByKey(changes: Change[]): Map<string, Change> {
  const result = new Map<string, Change>();
  for (const change of changes) result.set(canonicalJson(change), change);
  return result;
}

export function* externalIgnores(
  base: string,
  head: string,
  changed: Set<string>,
): Generator<readonly [string, Map<string, Change>]> {
  if (changed.size === 0) return;
  const manifestChanged = changed.has(manifest);
  const headEntries = treeEntries(head, new Set([...changed, manifest]), true);
  const after = scriptFlags(headEntries.get(manifest), manifestChanged);
  const baseEntries = manifestChanged ? treeEntries(base, changed, false) : undefined;
  const before = scriptFlags(baseEntries?.get(manifest), false);
  const isIgnoreFile = ignoreMatcher([...before.values(), ...after.values()]);
  for (const [file, entry] of Array.from(headEntries)) {
    if (entry.mode === "120000" && isIgnoreFile(file)) {
      throw new Error(
        JSON.stringify(file) +
          " is a symbolic link. Commit the ignore patterns directly at this path.",
      );
    }
  }

  const files = [...changed].filter(isIgnoreFile).sort();
  if (!manifestChanged && files.length === 0) return;
  const previousEntries = baseEntries ?? treeEntries(base, new Set(files), false);
  if (manifestChanged) {
    const changes = flagChanges(before, after);
    if (changes.length > 0) yield [manifest, changesByKey(changes)];
  }
  for (const file of files) {
    const previous = ignoreLines(previousEntries.get(file), file);
    const current = ignoreLines(headEntries.get(file), file);
    const { added, orderChanged } = patternChanges(previous, current);
    const changes: Change[] = [];
    for (const pattern of added) changes.push(["ignore-line", pattern]);
    if (orderChanged) changes.push(["ignore-line-order", previous, current]);
    if (changes.length > 0) yield [file, changesByKey(changes)];
  }
}
