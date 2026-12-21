import { AsyncLocalStorage } from "node:async_hooks";
import { basename, isAbsolute } from "node:path";

import { ToolError } from "../shared/output.ts";
import { supportedRuntime } from "./runtime.ts";

const resolved = Symbol("resolved");
const selected = Symbol("git");
export type ResolvedProgram = { readonly [resolved]: true };
// Only a Git selection issues this type. The WeakMap kind is the runtime check.
export type GitProgram = ResolvedProgram & { readonly [selected]: true };
// A Git handle belongs to the pass that selected it. Other programs carry no pass.
type Issued =
  | { readonly kind: "program"; readonly path: string }
  | { readonly kind: "git"; readonly path: string; readonly pass: Selection };
const programs = new WeakMap<ResolvedProgram, Issued>();

function issue(path: string): ResolvedProgram {
  const handle = Object.freeze({ [resolved]: true } as const);
  programs.set(handle, { kind: "program", path });
  return handle;
}

function issueGit(path: string, pass: Selection): GitProgram {
  const handle = Object.freeze({ [resolved]: true, [selected]: true } as const);
  programs.set(handle, { kind: "git", path, pass });
  return handle;
}

// Accept a Git handle only in the async context of its own pass, and only
// until that pass returns. A copied store or a continuation that outlived
// the pass fails here.
export function programPath(program: ResolvedProgram): string {
  const issued = programs.get(program);
  if (issued === undefined) throw new Error("Use a resolver-issued program.");
  if (issued.kind === "git" && (selection.getStore() !== issued.pass || !open.has(issued.pass)))
    throw new Error("Use the Git selection of the current inventory pass.");
  return issued.path;
}

// Git launchers accept only the running pass's Git selection, never another
// resolved program that happens to run Git.
export function gitProgramPath(program: GitProgram): string {
  const path = programPath(program);
  if (programs.get(program)?.kind !== "git")
    throw new Error("Use the Git selection of the current inventory pass.");
  return path;
}

export function absoluteSearchPath(path: string): string {
  return path
    .split(":")
    .filter((dir) => isAbsolute(dir))
    .join(":");
}

async function findProgram(name: string, path = process.env.PATH ?? "") {
  const { outside } = await import("./git.ts");
  return outside("program", name, path);
}
export function scannerProgram(name: "getfacl" | "/bin/ps" | "/usr/sbin/lsof"): ResolvedProgram {
  if (!["getfacl", "/bin/ps", "/usr/sbin/lsof"].includes(name)) throw new Error("Unknown scanner");
  return issue(name === "getfacl" ? "/usr/bin/getfacl" : name);
}

export function flockProgram(path: "/usr/bin/flock" | "/bin/flock"): ResolvedProgram {
  if (!["/usr/bin/flock", "/bin/flock"].includes(path)) throw new Error("Unknown flock path");
  return issue(path);
}

export function resolveProgram(name: string, path?: string): Promise<ResolvedProgram | undefined> {
  if (basename(name) === "git") throw new Error("Use the Git selection from inventory.");
  return findProgram(name, path).then((found) => (found ? issue(found) : undefined));
}

// Share the pass across module copies, but keep each issuer's WeakMap private.
// A missing selection is a result too. Never retry it after PATH changes.
type Selection = { readonly program: GitProgram | undefined };
const key = Symbol.for("@swarm-ax/swarmready-tools/worktree/git-selection");
const registry = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Selection> };
const selection = (registry[key] ??= new AsyncLocalStorage<Selection>());
// Passes of this module copy that have not returned yet.
const open = new WeakSet<Selection>();

// One selection per pass. Only approved entry points start one (see the
// worktree-program lint); everything else reads it with gitProgram().
export async function withGitSelection<T>(run: () => T | Promise<T>): Promise<T> {
  if (selection.getStore() !== undefined)
    throw new ToolError(
      "WORKTREE_DISCOVERY",
      "A Git selection is already active. Use one Git selection per pass. Keep all checkouts.",
      "Read the running pass's Git with gitProgram() instead of starting another selection.",
    );
  let found: string;
  try {
    found = await findProgram("git", absoluteSearchPath(process.env.PATH ?? ""));
  } catch {
    throw new ToolError(
      "WORKTREE_DISCOVERY",
      "Git selection failed or exceeded its deadline. Keep all checkouts.",
      "Run command -v git and check each directory on PATH.",
    );
  }
  const pass: { program: GitProgram | undefined } = { program: undefined };
  if (found) pass.program = issueGit(found, pass);
  Object.freeze(pass);
  open.add(pass);
  try {
    return await selection.run(pass, run);
  } finally {
    open.delete(pass);
  }
}

export function gitProgram(): GitProgram | undefined {
  return selection.getStore()?.program;
}

// True inside a pass, including one whose Git could not be confirmed.
export function gitSelectionActive(): boolean {
  return selection.getStore() !== undefined;
}

export const inspectionPath = "/usr/bin:/bin";

// Re-entry runs the current executable, including the packaged CLI. Never
// search PATH for the runtime or add a filesystem probe before supervision.
export function runtimeProgram(): ResolvedProgram {
  if (!isAbsolute(process.execPath)) throw new Error("Use an absolute runtime path.");
  return issue(process.execPath);
}

// The native build cannot interpret the worker text. Use the shared runtime
// predicate, so a real Node.js named nodejs passes and Bun named node fails.
export function nodeProgram(): ResolvedProgram | undefined {
  return supportedRuntime() ? runtimeProgram() : undefined;
}

export function shellProgram(): ResolvedProgram {
  return issue("/bin/sh");
}

export function requireProgram<P extends ResolvedProgram>(program: P | undefined): P {
  if (program === undefined) throw new Error("Use an executable in an absolute PATH prefix.");
  return program;
}
