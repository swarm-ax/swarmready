import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { shellQuote, ToolError } from "../shared/output.ts";
import { builtinCriteria } from "./builtin.generated.ts";
import type { BuiltinCriterion, CriterionCategory } from "./types.ts";

type Options = {
  repoDir?: string;
  config?: string;
  noUserConfig?: boolean;
  noRepoConfig?: boolean;
  builtinOnly?: boolean;
  environment?: NodeJS.ProcessEnv;
};
type DisabledCriterion = { id: string; reason: string; source: string };
type DesignCriteriaConfig = {
  repoRoot: string | undefined;
  criteria: readonly BuiltinCriterion[];
  disabled: readonly DisabledCriterion[];
  designPaths: readonly string[];
  hookPaths: readonly string[];
  minReasonLength: number;
};
type JsonObject = Record<string, unknown>;

const filename = "design-criteria.json";
const layerKeys = [
  "schemaVersion",
  "extendsBuiltin",
  "extendsBuiltinReason",
  "designPaths",
  "hookPaths",
  "minReasonLength",
  "criteria",
];
const fields = ["title", "statement", "category", "order"];
const categories = new Set(["agents", "architecture", "quality", "way-of-working"]);
const maxBytes = 1 << 20;

function invalid(file: string, message: string, repair = "vi -- " + shellQuote(file)): never {
  throw new ToolError("DESIGN_CRITERIA_CONFIG", shellQuote(file) + ": " + message, repair);
}

function object(value: unknown, file: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalid(file, "Expected a JSON object.");
  return value as JsonObject;
}

function checkKeys(value: JsonObject, keys: string[], file: string) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    invalid(file, "Unknown key. Allowed keys: " + keys.join(", ") + ".");
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function reasonText(value: unknown, key: string, file: string, min = 1): string {
  if (
    !text(value) ||
    value.trim().length < min ||
    /^(?:todo|tbd|fixme|wip|pending|none|n\/?a|ok|yes|no|done|met|gap|pass|-|\.{3}|cumple|sí|<[^>]*>)$/iu.test(
      value.trim(),
    )
  )
    invalid(file, key + " must explain the change in at least " + min + " characters.");
  return value.trim();
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function read(file: string, user: boolean, required: boolean): JsonObject | undefined {
  let fd: number;
  try {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink() === true)
      invalid(
        file,
        "Use a regular file in place of the symbolic link.",
        "ls -ld -- " + shellQuote(file),
      );
    if (entry && !entry.isFile())
      invalid(file, "Use a regular JSON file.", "ls -ld -- " + shellQuote(file));
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !required) return undefined;
    if (code === "ENOENT")
      invalid(
        file,
        "Required configuration does not exist.",
        'Create the file with {"schemaVersion":1}: vi -- ' + shellQuote(file),
      );
    invalid(file, "Cannot open configuration (" + code + ").", "ls -ld -- " + shellQuote(file));
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) invalid(file, "Use a regular JSON file.", "ls -ld -- " + shellQuote(file));
    if (user && stat.uid !== process.getuid?.())
      invalid(
        file,
        "Use a configuration owned by the current user.",
        "ls -ln -- " + shellQuote(file),
      );
    if (user && (stat.mode & 0o022) !== 0)
      invalid(
        file,
        "Configuration is writable by group or others.",
        "chmod go-w -- " + shellQuote(file),
      );
    if (stat.size > maxBytes)
      invalid(file, "Configuration exceeds 1 MiB. Split settings into smaller files.");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > stat.size)
      invalid(file, "Configuration grew during the read. Write it by atomic replacement.");
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    const value = object(data, file);
    if (value.schemaVersion !== 1) invalid(file, "Set schemaVersion to 1.");
    return value;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    invalid(
      file,
      error instanceof SyntaxError || error instanceof TypeError
        ? "Use valid UTF-8 JSON."
        : "Cannot read configuration.",
    );
  } finally {
    closeSync(fd);
  }
}

function fragmentFiles(dir: string, user: boolean): string[] {
  try {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) return [];
    if (!entry.isDirectory())
      invalid(dir, "Use a regular fragment directory.", "ls -ld -- " + shellQuote(dir));
    if (user && entry.uid !== process.getuid?.())
      invalid(
        dir,
        "Use a fragment directory owned by the current user.",
        "ls -ldn -- " + shellQuote(dir),
      );
    if (user && (entry.mode & 0o022) !== 0)
      invalid(
        dir,
        "Fragment directory is writable by group or others.",
        "chmod go-w -- " + shellQuote(dir),
      );
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    invalid(dir, "Cannot list configuration fragments.", "ls -ld -- " + shellQuote(dir));
  }
}

export function findDesignCriteriaRoot(start: string): string | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    for (const marker of [".swarmready", ".git"]) {
      const path = join(dir, marker);
      try {
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry?.isDirectory() === true || entry?.isFile() === true) return dir;
      } catch {
        invalid(path, "Cannot inspect repository marker.", "ls -ld -- " + shellQuote(path));
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

export function loadDesignCriteria(options: Options = {}): DesignCriteriaConfig {
  const active = new Map<string, BuiltinCriterion>();
  const builtinIds = new Set<string>();
  for (const criterion of builtinCriteria) {
    active.set(criterion.id, criterion);
    builtinIds.add(criterion.id);
  }
  const disabledById = new Map<string, DisabledCriterion>();
  let designPaths = ["docs/designs/**/*.md", "docs/adr/**/*.md"];
  let hookPaths: string[] = [];
  let minReasonLength = 12;

  function apply(change: JsonObject, file: string, fragment: boolean): boolean {
    const { id, action, reason, order, category, title, statement } = change;
    if (action !== "add" && action !== "override" && action !== "disable")
      invalid(file, "Set action to add, override, or disable.");
    const keys = ["id", "action"];
    if (fragment) keys.push("schemaVersion");
    if (action !== "disable") keys.push(...fields);
    if (action !== "add") keys.push("reason");
    checkKeys(change, keys, file);
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]*$/u.test(id))
      invalid(file, "Set id to a lowercase slug starting with a letter.");
    const previous = active.get(id);
    if (action === "add") {
      if (previous)
        invalid(file, id + " is already active. Use override with a reason to change it.");
    } else {
      if (!previous) invalid(file, "Set id to an active criterion for " + action + ": " + id + ".");
      const explanation = reasonText(reason, "reason", file, minReasonLength);
      if (action === "disable") {
        active.delete(id);
        builtinIds.delete(id);
        disabledById.set(id, { id, reason: explanation, source: file });
        return false;
      }
    }
    const nextOrder = order === undefined ? (previous?.order ?? 1000) : order;
    const nextCategory = category === undefined ? previous?.category : category;
    const nextTitle = title === undefined ? previous?.title : title;
    const nextStatement = statement === undefined ? previous?.statement : statement;
    if (!integer(nextOrder, 1)) invalid(file, "Set order to a positive integer.");
    if (typeof nextCategory !== "string" || !categories.has(nextCategory))
      invalid(file, "Set category to agents, architecture, quality, or way-of-working.");
    if (!text(nextTitle)) invalid(file, "Set title to non-empty text.");
    if (!text(nextStatement)) invalid(file, "Set statement to non-empty text.");
    active.set(id, {
      id,
      order: nextOrder,
      category: nextCategory as CriterionCategory,
      title: nextTitle,
      statement: nextStatement,
    });
    if (action === "add") disabledById.delete(id);
    return action === "add";
  }

  function paths(value: unknown, key: string, file: string): string[] {
    if (!Array.isArray(value) || !value.every(text))
      invalid(file, "Set " + key + " to an array of non-empty POSIX globs.");
    return value;
  }

  function layer(file: string, user: boolean, required: boolean, fragments = false) {
    const base = read(file, user, required);
    let added = false;
    if (base) {
      checkKeys(base, layerKeys, file);
      if (base.minReasonLength !== undefined) {
        if (!integer(base.minReasonLength, 1))
          invalid(file, "Set minReasonLength to a positive integer.");
        minReasonLength = base.minReasonLength;
      }
      if (base.extendsBuiltin === false) {
        reasonText(base.extendsBuiltinReason, "extendsBuiltinReason", file, minReasonLength);
        builtinIds.forEach((id) => active.delete(id));
        builtinIds.clear();
      } else if (base.extendsBuiltin !== undefined && base.extendsBuiltin !== true) {
        invalid(file, "Set extendsBuiltin to true or false.");
      } else if (base.extendsBuiltinReason !== undefined) {
        invalid(file, "Use extendsBuiltinReason with extendsBuiltin set to false.");
      }
      if (base.designPaths !== undefined)
        designPaths = paths(base.designPaths, "designPaths", file);
      if (base.hookPaths !== undefined) hookPaths = paths(base.hookPaths, "hookPaths", file);
      if (base.criteria !== undefined) {
        if (!Array.isArray(base.criteria))
          invalid(file, "Set criteria to an array of criterion changes.");
        for (const change of base.criteria)
          added = apply(object(change, file), file, false) || added;
      }
    }
    if (fragments) {
      const dir = join(dirname(file), "design-criteria.d");
      for (const name of fragmentFiles(dir, user)) {
        const source = join(dir, name);
        const change = read(source, user, false);
        if (change) added = apply(change, source, true) || added;
      }
    }
    if ((base?.extendsBuiltin === false && !added) || active.size === 0)
      invalid(file, "Add an active criterion with action add to keep the required set non-empty.");
  }

  let repoRoot: string | undefined;
  if (options.builtinOnly !== true) {
    const env = options.environment ?? process.env;
    if (options.noUserConfig !== true) {
      const explicit = env.SWARMREADY_DESIGN_CRITERIA_CONFIG ?? "";
      if (explicit.length > 0) layer(resolve(explicit.replace(/\/+$/u, "") || "/"), true, true);
      else {
        const xdg = env.XDG_CONFIG_HOME ?? "";
        const configuredHome = env.HOME ?? "";
        const home = isAbsolute(configuredHome) ? configuredHome : homedir();
        const configHome = isAbsolute(xdg) ? xdg : join(home, ".config");
        layer(join(configHome, "swarmready", filename), true, false, true);
      }
    }
    if (options.noRepoConfig !== true) {
      repoRoot = findDesignCriteriaRoot(options.repoDir ?? process.cwd());
      if (repoRoot !== undefined)
        layer(join(repoRoot, ".swarmready", filename), false, false, true);
    }
    if (options.config !== undefined) layer(resolve(options.config), false, true);
  }

  const criteria: BuiltinCriterion[] = [];
  active.forEach((criterion) => criteria.push(criterion));
  criteria.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const disabled: DisabledCriterion[] = [];
  disabledById.forEach((criterion) => disabled.push(criterion));
  return { repoRoot, criteria, disabled, designPaths, hookPaths, minReasonLength };
}
