import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { closeOnExec, currentUid } from "./lock-dir.ts";

declare function __srConfigOutside(fd: number, name: Buffer, root: Buffer): number;

function verifiedDarwinConfig(fd: number, path: string, roots: readonly string[]): boolean {
  if (process.argv[0] !== "scriptc") return false;
  const name = Buffer.from(path + "\0");
  if (roots.length === 0) return __srConfigOutside(fd, name, Buffer.from("\0")) === 1;
  return roots.every(
    (root) => isAbsolute(root) && __srConfigOutside(fd, name, Buffer.from(root + "\0")) === 1,
  );
}

const configMaxBytes = 65536;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ContainerMountRule {
  readonly source: string;
  readonly destination: string;
  readonly readOnly: true;
  readonly name?: string;
  readonly image?: string;
}

function absolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    resolve(value) === value &&
    !/\p{Cc}/u.test(value)
  );
}

export function validMountRules(value: unknown): value is ContainerMountRule[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
      const rule = item as Record<string, unknown>;
      return (
        Object.keys(rule).every((key) =>
          ["source", "destination", "readOnly", "image", "name"].includes(key),
        ) &&
        absolutePath(rule.source) &&
        absolutePath(rule.destination) &&
        rule.readOnly === true &&
        (rule.name !== undefined || rule.image !== undefined) &&
        (rule.name === undefined ||
          (typeof rule.name === "string" && /^\/?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(rule.name))) &&
        (rule.image === undefined ||
          (typeof rule.image === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]*$/u.test(rule.image)))
      );
    })
  );
}

export interface UserRetireConfigOptions {
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly preferenceCommand?: string;
  readonly expectedUid?: number;
  readonly excludedRoots?: readonly string[];
}

export type UserRetireConfigResult =
  | {
      readonly status: "ok";
      readonly path: string;
      readonly retire: "advise" | "auto";
      readonly autoRetireEnabled: boolean | undefined;
      readonly darwinProcessVisibility?: "same-uid-visible";
      readonly linuxProcessVisibility?: "same-uid-visible";
      readonly optOutLabels: readonly string[];
      readonly containerMountAllowlist?: readonly ContainerMountRule[];
      readonly containers: "default" | "none";
    }
  | {
      readonly status: "disabled";
      readonly path: string;
      readonly reason: "user-retirement-disabled";
      readonly next: string;
    }
  | {
      readonly status: "unknown";
      readonly path: string;
      readonly reason: "unknown-retirement-preference";
      readonly next: string;
      readonly detail: string;
    };

export function defaultUserConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg !== "") {
    if (!isAbsolute(xdg)) return undefined;
    return join(xdg, "swarmready", "worktree.json");
  }
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  if (home === "" || !isAbsolute(home)) return undefined;
  return join(home, ".config", "swarmready", "worktree.json");
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

// Canonicalize a path without calling realpathSync (allowed by worktree-program
// lint guard): walks path segments via lstatSync/readlinkSync up to 40 symlinks.
// If a trailing segment is ENOENT, returns the canonicalized existing ancestor
// joined with the remaining lexical tail so symlink parents into excludedRoots
// are still caught even when the target file does not exist.
function canonicalizePrefix(
  input: string,
):
  | { readonly ok: true; readonly canonical: string }
  | { readonly ok: false; readonly detail: string } {
  const normalized = normalizeDirPath(input);
  let cur = "/";
  const queue = normalized === "/" ? [] : normalized.slice(1).split("/");
  let symlinks = 0;
  while (queue.length > 0) {
    const seg = queue.shift() as string;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") {
        return { ok: true, canonical: join(cur, seg, ...queue) };
      }
      return { ok: false, detail: "cannot inspect user config parent (" + code + ")" };
    }
    if (st.isSymbolicLink()) {
      symlinks++;
      if (symlinks > 40) {
        return { ok: false, detail: "user config parent symlink loop" };
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        return { ok: false, detail: "cannot resolve user config parent symlink (" + code + ")" };
      }
      const targetResolved = isAbsolute(linkTarget)
        ? normalizeDirPath(linkTarget)
        : normalizeDirPath(resolve(cur, linkTarget));
      cur = "/";
      const rest = targetResolved === "/" ? [] : targetResolved.slice(1).split("/");
      queue.unshift(...rest);
    } else {
      cur = next;
    }
  }
  return { ok: true, canonical: cur };
}

function insideExcluded(path: string, excluded: readonly string[]): boolean {
  const norm = normalizeDirPath(path);
  return excluded.some((root) => {
    const r = normalizeDirPath(root);
    return norm === r || norm.startsWith(r + "/");
  });
}

function expandExcludedRoots(excluded: readonly string[]): string[] {
  const out = new Set<string>();
  for (const root of excluded) {
    if (!isAbsolute(root) || root.includes("\0")) continue;
    out.add(normalizeDirPath(root));
    const canon = canonicalizePrefix(root);
    if (canon.ok) out.add(normalizeDirPath(canon.canonical));
  }
  return [...out];
}

// Read trusted user worktree preferences (outside repo/checkout) with
// O_NOFOLLOW | O_NONBLOCK and lstat === fstat owner/regular-file checks (O2, F9).
export function readUserRetireConfig(
  options: UserRetireConfigOptions = {},
): Promise<UserRetireConfigResult> {
  const next = options.preferenceCommand ?? "swarmready help worktree";
  const path = options.configPath ?? defaultUserConfigPath(options.env);
  if (path === undefined || !isAbsolute(path) || path.includes("\0")) {
    return Promise.resolve({
      status: "unknown",
      path: path ?? "",
      reason: "unknown-retirement-preference",
      next,
      detail: "unusable user config path",
    });
  }
  const excluded = expandExcludedRoots(options.excludedRoots ?? []);
  const parentCanon = canonicalizePrefix(dirname(path));
  if (!parentCanon.ok) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: parentCanon.detail,
    });
  }
  if (insideExcluded(path, excluded) || insideExcluded(parentCanon.canonical, excluded)) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "user config path inside repository or checkout",
    });
  }

  let listed: ReturnType<typeof lstatSync>;
  try {
    listed = lstatSync(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") {
      // Absent user config defaults to advise (Design v5 Step 1.3).
      return Promise.resolve({
        status: "ok",
        path,
        retire: "advise",
        autoRetireEnabled: undefined,
        optOutLabels: [],
        containers: "default",
      });
    }
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "cannot inspect user config (" + code + ")",
    });
  }

  const rawUid = options.expectedUid ?? currentUid();
  if (rawUid === undefined) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "cannot determine effective uid",
    });
  }
  const uid = BigInt(rawUid);
  if (
    !listed.isFile() ||
    listed.isSymbolicLink() ||
    listed.uid !== uid ||
    (listed.mode & 0o022n) !== 0n ||
    listed.size > BigInt(configMaxBytes)
  ) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail:
        "user config must be an owner-owned non-group/world-writable regular file within 64 KiB",
    });
  }

  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
    );
  } catch (error) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail:
        "cannot open user config (" + ((error as NodeJS.ErrnoException).code ?? "unknown") + ")",
    });
  }

  let raw: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== listed.dev ||
      opened.ino !== listed.ino ||
      opened.uid !== uid ||
      (opened.mode & 0o022n) !== 0n ||
      opened.nlink !== 1n ||
      opened.size > BigInt(configMaxBytes)
    ) {
      return Promise.resolve({
        status: "unknown",
        path,
        reason: "unknown-retirement-preference",
        next,
        detail: "user config identity or safety check failed",
      });
    }
    if (process.platform === "linux" && excluded.length > 0) {
      let fdCanonical: string;
      try {
        fdCanonical = readlinkSync("/proc/self/fd/" + String(fd));
      } catch {
        return Promise.resolve({
          status: "unknown",
          path,
          reason: "unknown-retirement-preference",
          next,
          detail: "cannot verify canonical path of opened user config",
        });
      }
      if (
        !isAbsolute(fdCanonical) ||
        fdCanonical.endsWith(" (deleted)") ||
        insideExcluded(fdCanonical, excluded) ||
        insideExcluded(dirname(fdCanonical), excluded)
      ) {
        return Promise.resolve({
          status: "unknown",
          path,
          reason: "unknown-retirement-preference",
          next,
          detail: "user config path inside repository or checkout",
        });
      }
    }
    const buf = Buffer.alloc(configMaxBytes + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > configMaxBytes) {
        return Promise.resolve({
          status: "unknown",
          path,
          reason: "unknown-retirement-preference",
          next,
          detail: "user config exceeds 64 KiB",
        });
      }
    }
    if (
      process.platform === "darwin" &&
      !verifiedDarwinConfig(fd, path, options.excludedRoots ?? [])
    ) {
      return Promise.resolve({
        status: "unknown",
        path,
        reason: "unknown-retirement-preference",
        next,
        detail: "cannot verify opened user config outside repository and checkouts",
      });
    }
    raw = buf.subarray(0, len);
  } catch (error) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail:
        "failed reading user config (" + ((error as NodeJS.ErrnoException).code ?? "unknown") + ")",
    });
  } finally {
    closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(raw));
  } catch {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "malformed JSON in user config",
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "user config must be a JSON object",
    });
  }
  const obj = parsed as Record<string, unknown>;
  const retireVal = obj.retire ?? "advise";
  if (retireVal === "off") {
    return Promise.resolve({
      status: "disabled",
      path,
      reason: "user-retirement-disabled",
      next,
    });
  }
  if (retireVal !== "advise" && retireVal !== "auto") {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "invalid retire preference",
    });
  }

  let autoRetireEnabled: boolean | undefined;
  if (obj.autoRetireEnabled !== undefined) {
    if (typeof obj.autoRetireEnabled !== "boolean") {
      return Promise.resolve({
        status: "unknown",
        path,
        reason: "unknown-retirement-preference",
        next,
        detail: "autoRetireEnabled must be boolean",
      });
    }
    autoRetireEnabled = obj.autoRetireEnabled;
  }

  const darwinProcessVisibility = obj.darwinProcessVisibility;
  if (darwinProcessVisibility !== undefined && darwinProcessVisibility !== "same-uid-visible") {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: 'Set darwinProcessVisibility to "same-uid-visible" or omit it.',
    });
  }

  const linuxProcessVisibility = obj.linuxProcessVisibility;
  if (linuxProcessVisibility !== undefined && linuxProcessVisibility !== "same-uid-visible") {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: 'Set linuxProcessVisibility to "same-uid-visible" or omit it.',
    });
  }

  const optOutLabels: string[] = [];
  if (obj.optOutLabels !== undefined) {
    if (!Array.isArray(obj.optOutLabels)) {
      return Promise.resolve({
        status: "unknown",
        path,
        reason: "unknown-retirement-preference",
        next,
        detail: "optOutLabels must be an array of non-empty strings",
      });
    }
    for (const item of obj.optOutLabels) {
      if (typeof item !== "string" || item.trim() === "") {
        return Promise.resolve({
          status: "unknown",
          path,
          reason: "unknown-retirement-preference",
          next,
          detail: "optOutLabels must be an array of non-empty strings",
        });
      }
      optOutLabels.push(item);
    }
  }

  const rules = obj.containerMountAllowlist;
  if (rules !== undefined && !validMountRules(rules)) {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail:
        "Each containerMountAllowlist entry requires canonical absolute source and destination paths, readOnly true and an exact image or name.",
    });
  }
  const containers = obj.containers ?? "default";
  if (containers !== "default" && containers !== "none") {
    return Promise.resolve({
      status: "unknown",
      path,
      reason: "unknown-retirement-preference",
      next,
      detail: "invalid containers preference",
    });
  }

  return Promise.resolve({
    status: "ok",
    path,
    retire: retireVal,
    autoRetireEnabled,
    ...(darwinProcessVisibility === undefined ? {} : { darwinProcessVisibility }),
    ...(linuxProcessVisibility === undefined ? {} : { linuxProcessVisibility }),
    optOutLabels,
    ...(rules === undefined ? {} : { containerMountAllowlist: rules }),
    containers,
  });
}
