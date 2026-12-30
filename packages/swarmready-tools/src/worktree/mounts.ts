import { shellQuote } from "../shared/output.ts";
import { exportPaths, type ExportTable } from "./mount-exports.ts";

// mountinfo uses paths relative to the reader's root. Bind sources are
// identified by filesystem device and root, never by the source label.
export interface Layer {
  key: string;
  path: string;
}
export interface Mount {
  id: string;
  parent: string;
  device: string;
  root: string;
  point: string;
  type: string;
  source: string;
  flags: string;
  sbOptions: string;
  readOnly: boolean;
  // Stacked filesystems expose other directories. Opaque ones do not list them.
  stacked: boolean;
  layers: Layer[];
  opaque: boolean;
}
export type Table = Mount[];
export const darwinTables = new WeakMap<
  Table,
  { target: string; admin: string; table: string; anchors: string }
>();

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// #581: escape non-UTF-8 or control-character mountpoints into a single-line,
// lossless shell token (ANSI-C $'...' with 3-digit octal escapes) so next
// hints never contain U+FFFD or split across lines.
export function formatMountTarget(rawLatin1: string): string {
  const bytes = Buffer.from(rawLatin1, "latin1");
  try {
    const decoded = utf8Fatal.decode(bytes);
    if (Buffer.from(decoded, "utf8").equals(bytes) && !/[\p{Cc}]/u.test(decoded))
      return shellQuote(decoded);
  } catch {
    // Non-UTF-8 bytes fall through to ANSI-C byte quoting.
  }
  let out = "$'";
  for (const b of bytes) {
    if (b === 0x5c) out += "\\\\";
    else if (b === 0x27) out += "\\'";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b === 0x09) out += "\\t";
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  return out + "'";
}

export function nestedMountNext(rawLatin1: string): string {
  return "findmnt --target " + formatMountTarget(rawLatin1);
}
function decode(s: string) {
  return s.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}
const layerKeys = ["lowerdir", "lowerdir+", "datadir+", "upperdir", "workdir"];
// Split on commas before decoding: the kernel prints a comma in a path as \054.
function overlay(options: string): Layer[] {
  const layers: Layer[] = [];
  for (const option of options.split(",")) {
    const eq = option.indexOf("=");
    const key = eq < 0 ? option : option.slice(0, eq);
    if (!key.includes("dir") || key === "redirect_dir") continue;
    if (eq < 0 || !layerKeys.includes(key)) {
      layers.push({ key, path: "" });
      continue;
    }
    const value = decode(option.slice(eq + 1));
    let path = "";
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (c === "\\") {
        i++;
        if (i === value.length) layers.push({ key, path: "" });
        else path += value[i];
      } else if (c === ":" && key === "lowerdir") {
        if (path !== "") layers.push({ key, path });
        path = "";
      } else path += c;
    }
    layers.push({ key, path });
  }
  if (!layers.some((l) => l.key === "lowerdir" || l.key === "lowerdir+"))
    layers.push({ key: "lowerdir", path: "" });
  return layers;
}
function fuse(type: string) {
  return type === "fuseblk" || type === "fuse" || type.startsWith("fuse.");
}
function stacking(type: string, source: string, options: string) {
  if (type === "overlay" || type === "overlayfs")
    return { stacked: true, layers: overlay(options), opaque: false };
  if (!fuse(type) && !["shiftfs", "ecryptfs", "aufs"].includes(type))
    return { stacked: false, layers: [], opaque: false };
  if (type !== "aufs" && source.startsWith("/"))
    return { stacked: true, layers: [{ key: "source", path: source }], opaque: false };
  // Without allow_other or allow_root, only the mounting user can use a FUSE mount.
  const shared = options.split(",").some((o) => o === "allow_other" || o === "allow_root");
  return { stacked: true, layers: [], opaque: !fuse(type) || shared };
}
// Allocation-free: matching calls this for every mount on every walk step.
function under(path: string, base: string) {
  return (
    base === "/" ||
    (path.startsWith(base) && (path.length === base.length || path[base.length] === "/"))
  );
}
function append(base: string, suffix: string) {
  return suffix === "" || suffix === "/" ? base : base === "/" ? suffix : base + suffix;
}
function suffix(path: string, base: string) {
  return base === "/" ? path : path.slice(base.length);
}
export function parseMounts(data: string, root = "/"): Table {
  const mounts: Table = [];
  const ids = new Set<string>();
  for (const line of data.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    const [id, parent, device, sourceRoot, point, flags] = parts;
    const dash = parts.indexOf("-", 6);
    const type = parts[dash + 1],
      source = parts[dash + 2],
      options = parts[dash + 3];
    if (
      id === undefined ||
      id === "" ||
      parent === undefined ||
      parent === "" ||
      !/^\d+$/u.test(id) ||
      !/^\d+$/u.test(parent) ||
      ids.has(id) ||
      device === undefined ||
      device === "" ||
      !/^\d+:\d+$/u.test(device) ||
      sourceRoot === undefined ||
      sourceRoot === "" ||
      point?.startsWith("/") !== true ||
      flags === undefined ||
      flags === "" ||
      dash < 6 ||
      type === undefined ||
      type === "" ||
      source === undefined ||
      source === "" ||
      options === undefined ||
      options === "" ||
      parts.length !== dash + 4
    )
      throw new Error("Invalid mountinfo entry");
    ids.add(id);
    if ([sourceRoot, point, type, source].some((value) => /\\(?![0-3][0-7]{2})/u.test(value)))
      throw new Error("Invalid mountinfo entry");
    const decoded = decode(source);
    const readOnly = flags.split(",").includes("ro") || options.split(",").includes("ro");
    mounts.push({
      id,
      parent,
      device,
      root: decode(sourceRoot).replace(/\/\/deleted$/u, "") || "/",
      point: append(root, decode(point)),
      type,
      source: decoded,
      flags,
      sbOptions: options,
      readOnly,
      ...stacking(type, decoded, options),
    });
  }
  if (!mounts.length) throw new Error("Missing mountinfo");
  return mounts;
}

// Path resolution crosses the first mountpoint below the current mount. A mount
// stacked at the same point is a child of the mount it covers, so the walk ends
// at the top of each stack whatever the table order.
function resolver(table: Table) {
  const children = new Map<string, Mount[]>();
  const roots: Mount[] = [];
  const byId = new Map(table.map((m) => [m.id, m]));
  for (const m of table) {
    const parent = m.parent === m.id ? undefined : byId.get(m.parent);
    if (!parent) roots.push(m);
    // A child outside its parent's point cannot be crossed from it.
    else if (under(m.point, parent.point)) push(children, m.parent, m);
  }
  function pick(list: Mount[], path: string, deepest: boolean) {
    let best: Mount[] = [];
    for (const m of list) {
      if (!under(path, m.point)) continue;
      const order = best[0] === undefined ? 0 : m.point.length - best[0].point.length;
      if (best[0] === undefined || (deepest ? order > 0 : order < 0)) best = [m];
      else if (order === 0) best.push(m);
    }
    return best.length === 1 ? best[0] : best.length ? null : undefined;
  }
  return (path: string): Mount | undefined => {
    let current = pick(roots, path, true);
    for (let steps = 0; current; steps++) {
      if (steps > table.length) return undefined;
      const parent: Mount = current;
      const next = pick(children.get(parent.id) ?? [], path, false);
      if (next === undefined) return parent;
      current = next;
    }
    return undefined;
  };
}
function translate(checkout: string, root: string, point: string) {
  if (under(checkout, root)) return append(point, suffix(checkout, root));
  if (under(root, checkout)) return point;
  return undefined;
}
function nfs(m: Mount) {
  return m.type === "nfs" || m.type === "nfs4";
}
function nfsExport(source: string) {
  const parts = /^(\[[^\]]+\]|[^:]+):(\/.*)$/su.exec(source);
  if (parts?.[2] === undefined || parts[1] === undefined) return undefined;
  const path = lexical(parts[2]);
  return path === null ? undefined : { server: parts[1].toLowerCase(), path };
}
function sharedExport(a: Mount, b: Mount) {
  const left = nfsExport(a.source),
    right = nfsExport(b.source);
  return (
    !left ||
    !right ||
    (left.server === right.server && (under(left.path, right.path) || under(right.path, left.path)))
  );
}
function push<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
// Reject . and .. when links cannot be followed. Missing paths return null.
export function lexical(path: string): string | null {
  if (path.split("/").some((p) => p === ".." || p === ".")) return null;
  return path.replace(/\/+/gu, "/").replace(/\/$/u, "") || "/";
}
export function nestedMount(table: Table, target: string, admin?: string): string | undefined {
  const targetPath = lexical(target) ?? target;
  const adminPath = admin === undefined ? undefined : (lexical(admin) ?? admin);
  return table.find(
    (m) =>
      (m.point !== targetPath && under(m.point, targetPath)) ||
      (adminPath !== undefined && under(m.point, adminPath)),
  )?.point;
}
export interface LinuxProcessEvidence {
  visibility: "same-uid-visible";
  sameUid: number;
  sameUidAllowlisted: number;
  sameUidContainerVerified: number;
  sameUidDenied: number;
  otherUidSkipped: number;
  /** Mount namespaces with a readable link and a parsed table, excluding the scanner's. */
  foreignNamespaces: number;
}
export interface Match {
  nested?: string | undefined;
  container?: boolean | undefined;
  containerMounts?: import("./containers.ts").ContainerMount[] | undefined;
  active: boolean;
  exposed: boolean;
  uncertain?: string | undefined;
  linuxProcessEvidence?: LinuxProcessEvidence;
}
export function withLinuxProcessEvidence(match: Match, evidence: LinuxProcessEvidence): Match {
  return {
    nested: match.nested,
    container: match.container,
    containerMounts: match.containerMounts,
    active: match.active,
    exposed: match.exposed,
    uncertain: match.uncertain,
    linuxProcessEvidence: evidence,
  };
}
const maxStackedHops = 8;
// Standard non-stacking kernel filesystems whose superblock key=/... options
// (such as btrfs subvol=/... or cifs/smb3 unc=//... and prefixpath=/...) are
// not VFS paths in the mounting namespace.
const nonStackingKernelFs = new Set([
  "autofs",
  "bcachefs",
  "binfmt_misc",
  "bpf",
  "btrfs",
  "cgroup",
  "cgroup2",
  "cifs",
  "configfs",
  "debugfs",
  "devpts",
  "devtmpfs",
  "efivarfs",
  "erofs",
  "exfat",
  "ext2",
  "ext3",
  "ext4",
  "f2fs",
  "hugetlbfs",
  "iso9660",
  "jfs",
  "mqueue",
  "msdos",
  "nfs",
  "nfs4",
  "nfsd",
  "nsfs",
  "ntfs",
  "ntfs3",
  "proc",
  "pstore",
  "ramfs",
  "reiserfs",
  "rpc_pipefs",
  "securityfs",
  "selinuxfs",
  "smb3",
  "squashfs",
  "sysfs",
  "tmpfs",
  "tracefs",
  "udf",
  "vfat",
  "xfs",
  "zfs",
]);
interface Key {
  device: string;
  root: string;
  home: boolean;
}
// Resolve layer paths once per pass. The same checkout can be visible in
// another namespace, including through an inherited descriptor. Table 0 is the
// inspector's. canonical(path, table) follows links in that table's namespace.
export function mountMatcher(
  tables: Table[],
  ancestors: Set<string>,
  canonical: (path: string, table: number) => string | null = lexical,
  probes: {
    readTable?: (kind: ExportTable) => string;
    directory?: (path: string, table: number) => boolean | null;
    // Use local mounts to resolve devices and layers. Report exposure in the
    // foreign tables, including copies with the same kernel mount ID.
    foreignExposureOnly?: boolean;
  } = {},
) {
  const own = tables[0] ?? [];
  const ownSet = new Set(own);
  const resolvers = tables.map(resolver);
  const resolveOwn = resolvers[0] ?? (() => undefined);
  const byDevice = new Map<string, Mount[]>();
  for (const table of tables) for (const m of table) push(byDevice, m.device, m);
  const unknown: Mount[] = [];
  const layers = new Map<string, { mount: Mount; root: string }[]>();
  // Every table that lists a layer resolves it in the inspector's namespace too.
  // null: the namespace cannot name the path; undefined: no usable mount.
  const located = new Map<
    string,
    { path: string; device: string; root: string } | null | undefined
  >();
  function at(raw: string, index: number) {
    const key = index + "\0" + raw;
    if (located.has(key)) return located.get(key);
    const path = canonical(raw, index);
    const base = path === null ? undefined : resolvers[index]?.(path);
    const result =
      path === null
        ? null
        : !base || !base.root.startsWith("/")
          ? undefined
          : { path, device: base.device, root: append(base.root, suffix(path, base.point)) };
    located.set(key, result);
    return result;
  }
  const exports = probes.readTable
    ? (exportPaths(probes.readTable)?.map((raw) => at(raw, 0) ?? null) ?? null)
    : [];
  // Docker layers exist only in the host namespace. Keep a layer unless no namespace resolves it.
  function locate(raw: string, table: number) {
    if (!raw.startsWith("/")) return undefined;
    const found: { device: string; root: string }[] = [];
    for (const index of new Set([0, table])) {
      const place = at(raw, index);
      if (place === null) continue;
      if (place === undefined) return undefined;
      found.push(place);
    }
    return found.length ? found : undefined;
  }
  for (const [index, table] of tables.entries())
    for (const mount of table) {
      if (mount.opaque || (!mount.root.startsWith("/") && mount.type !== "nsfs"))
        unknown.push(mount);
      if (fuse(mount.type) && mount.source.startsWith("/") && probes.directory) {
        const source = canonical(mount.source, index);
        const directory = source === null ? null : probes.directory(source, index);
        if (directory !== true) {
          if (
            directory === null ||
            mount.type === "fuseblk" ||
            mount.sbOptions.split(",").some((o) => o === "allow_other" || o === "allow_root")
          )
            unknown.push(mount);
          continue;
        }
      }
      // A foreign filesystem may expose a path through an unfamiliar option.
      if (index !== 0 && !mount.stacked && !nonStackingKernelFs.has(mount.type)) {
        for (const option of mount.sbOptions.split(",")) {
          const eq = option.indexOf("=");
          if (eq < 0) continue;
          const path = decode(option.slice(eq + 1));
          if (!path.startsWith("/")) continue;
          const place = at(path, index);
          if (!place) unknown.push(mount);
          else push(layers, place.device, { mount, root: place.root });
        }
      }
      for (const { path } of mount.layers) {
        const found = locate(path, index);
        if (found === undefined) unknown.push(mount);
        else for (const { device, root } of found) push(layers, device, { mount, root });
      }
    }
  // Removing the checkout through a stacked mount deletes files in its upper
  // directory or FUSE source. Follow that chain in the inspector's namespace.
  function keys(m: Mount, path: string, depth: number): Key[] | string {
    const key = {
      device: m.device,
      root: append(m.root, suffix(path, m.point)),
      home: depth === 0,
    };
    if (!m.stacked) return [key];
    const overlayHome = m.type === "overlay" || m.type === "overlayfs";
    const backing = m.layers.filter((l) => l.key === (overlayHome ? "upperdir" : "source"));
    if (overlayHome && backing.length === 0) return [key];
    const raw = backing[0]?.path ?? "";
    if (backing.length !== 1 || m.type === "ecryptfs" || depth > 3 || !raw.startsWith("/"))
      return m.point;
    const base = canonical(raw, 0);
    if (base === null) return m.point;
    const full = append(base, key.root);
    const below = resolveOwn(full);
    if (!below || !below.root.startsWith("/")) return m.point;
    const more = keys(below, full, depth + 1);
    return typeof more === "string" ? more : [key, ...more];
  }
  return (target: string, id?: string, admin?: string): Match => {
    const home = id === undefined ? resolveOwn(target) : own.find((m) => m.id === id);
    if (!home || !home.root.startsWith("/") || !under(target, home.point))
      return { active: false, exposed: true, uncertain: target };
    const homeId = home.id;

    // Only the checkout's own entry, by mount ID, is not another view of it.
    const self = (m: Mount) =>
      m.id === homeId && m.device === home.device && m.root === home.root && m.point === home.point;
    if (nfs(home))
      for (const m of tables.flat())
        if (m !== home && (m.device === home.device || (nfs(m) && sharedExport(m, home))))
          return { active: false, exposed: true, uncertain: m.point };
    const match: Match = {
      active: ancestors.has(target),
      exposed: home.stacked || home.type === "nsfs",
    };
    const targetPath = canonical(target, 0) ?? target;
    // Removal descends into a nested mount and deletes its files.
    const nested = nestedMount(
      own,
      targetPath,
      admin === undefined ? undefined : (canonical(admin, 0) ?? admin),
    );
    if (nested !== undefined) {
      match.exposed = true;
      match.nested = nested;
      match.uncertain = nested;
    }
    const chain = keys(home, target, 0);
    if (typeof chain === "string") {
      match.exposed = true;
      match.uncertain ??= chain;
    }
    const localPrefixes: string[] = [targetPath];
    function check(m: Mount, prefix: string | undefined, key: Key) {
      if (prefix === undefined) return;
      if (ownSet.has(m) && prefix !== targetPath) localPrefixes.push(prefix);
      if (probes.foreignExposureOnly === true ? !ownSet.has(m) : !(key.home && self(m)))
        match.exposed = true;
      if (ancestors.has(prefix)) match.active = true;
    }
    function opaque(m: Mount) {
      if (probes.foreignExposureOnly === true && ownSet.has(m)) return;
      match.exposed = true;
      if (ancestors.has(m.point)) match.uncertain ??= m.point;
    }
    // A layer can itself be bound or used by another stacked mount.
    // Breadth-first traversal visits each device/root at its shortest depth.
    const queue = (typeof chain === "string" ? [] : chain).map((key) => ({ ...key, depth: 0 }));
    const seen = new Set(queue.map(({ device, root }) => device + "\0" + root));
    for (const key of queue) {
      for (const m of byDevice.get(key.device) ?? []) {
        if (!m.root.startsWith("/")) opaque(m);
        else check(m, translate(key.root, m.root, m.point), key);
      }
      for (const { mount, root } of layers.get(key.device) ?? []) {
        const sbPath = translate(key.root, root, "/");
        if (sbPath === undefined) continue;
        if (!mount.root.startsWith("/")) {
          match.uncertain ??= mount.point;
          match.exposed = true;
          continue;
        }
        const prefix = translate(sbPath, mount.root, mount.point);
        if (prefix === undefined) continue;
        const identity = mount.device + "\0" + sbPath;
        check(mount, prefix, key);
        if (seen.has(identity)) continue;
        const depth = key.depth + 1;
        if (depth === maxStackedHops) {
          match.uncertain ??= mount.point;
          match.exposed = true;
          continue;
        }
        seen.add(identity);
        queue.push({ device: mount.device, root: sbPath, home: false, depth });
      }
    }
    if (
      !nfs(home) &&
      home.type !== "cifs" &&
      home.type !== "smb3" &&
      (!exports ||
        exports.some(
          (entry) =>
            entry === null ||
            localPrefixes.some(
              (prefix) => under(entry.path, prefix) || under(prefix, entry.path),
            ) ||
            queue.some(
              (key) =>
                entry.device === key.device &&
                (under(entry.root, key.root) || under(key.root, entry.root)),
            ),
        ))
    ) {
      match.exposed = true;
      match.uncertain ??= target;
    }
    for (const m of unknown) opaque(m);
    return match;
  };
}

export type MountDiffMode = "pre-git" | "post-git";

export type DetailedMountDiff =
  | { readonly status: "unchanged" }
  | { readonly status: "nested-mount"; readonly mountpoint: string; readonly next: string }
  | { readonly status: "mount-changed"; readonly detail: string };

function toMountPath(path: string | Buffer): string | null {
  const latin1 = Buffer.isBuffer(path)
    ? path.toString("latin1")
    : Buffer.from(path, "utf8").toString("latin1");
  return lexical(latin1);
}

function ancestorChain(path: string): string[] {
  const list: string[] = [path];
  let current = path;
  while (current !== "/") {
    const slash = current.lastIndexOf("/");
    current = slash <= 0 ? "/" : current.slice(0, slash);
    list.push(current);
  }
  return list;
}

function mountIdentity(m: Mount): string {
  return [m.id, m.parent, m.device, m.root, m.point, m.type, m.readOnly ? "ro" : "rw"].join("\0");
}

function fullMountSignature(m: Mount): string {
  return [m.id, m.parent, m.device, m.root, m.point, m.type, m.source, m.flags, m.sbOptions].join(
    "\0",
  );
}

function isNetworkOrNonOverlayStacking(type: string): boolean {
  return (
    fuse(type) ||
    type === "ecryptfs" ||
    type === "shiftfs" ||
    type === "aufs" ||
    type === "nfs" ||
    type === "nfs4" ||
    type === "cifs" ||
    type === "smb3"
  );
}

export function resolveMountForPath(table: Table, path: string | Buffer): Mount | undefined {
  const normalized = toMountPath(path);
  if (normalized === null) return undefined;
  return resolver(table)(normalized);
}

// F15: check if the selected mount for path has `ro` in either per-mount flags
// or superblock options. Unresolvable paths fail closed (true).
export function mountReadOnly(table: Table, path: string | Buffer): boolean {
  const pair = darwinTables.get(table);
  if (pair) return path !== pair.target && path !== pair.admin;
  const mount = resolveMountForPath(table, path);
  return mount === undefined ? true : mount.readOnly;
}

// Shared mountinfo diff rule (Step 6 diffs #1-#5 and F28 baseline diff) plus
// the post-Git variant (Step 7 diff #6, B14).
export function diffMounts(
  before: Table,
  after: Table,
  targets: { readonly target: string | Buffer; readonly admin?: string | Buffer },
  mode: MountDiffMode = "pre-git",
): DetailedMountDiff {
  const targetPath = toMountPath(targets.target);
  const adminPath = targets.admin === undefined ? undefined : toMountPath(targets.admin);
  if (targetPath === null || (targets.admin !== undefined && adminPath === null))
    return { status: "mount-changed", detail: "unresolvable target or admin path" };

  // 1. Any nested mount strictly under target or at/under admin in `after`.
  const nested = nestedMount(after, targetPath, adminPath ?? undefined);
  if (nested !== undefined)
    return { status: "nested-mount", mountpoint: nested, next: nestedMountNext(nested) };

  const resolveBefore = resolver(before);
  const resolveAfter = resolver(after);
  const watchedPaths =
    adminPath !== undefined && adminPath !== null ? [targetPath, adminPath] : [targetPath];

  // 2. Any new/changed mount placed directly AT target or admin (F28 / B14).
  const beforeFull = new Set(before.map(fullMountSignature));
  const newOrChanged = after.filter((m) => !beforeFull.has(fullMountSignature(m)));
  for (const m of newOrChanged) {
    if (
      m.point === targetPath ||
      (adminPath !== undefined && adminPath !== null && m.point === adminPath)
    )
      return {
        status: "mount-changed",
        detail: "mount added or changed directly at " + formatMountTarget(m.point),
      };
  }

  // 3. Any change to the mount containing target, admin, or any of their parent directories.
  const watchedMounts: { path: string; mount: Mount; fsRoot: string }[] = [];
  for (const watchPath of watchedPaths) {
    for (const ancestor of ancestorChain(watchPath)) {
      const mBefore = resolveBefore(ancestor);
      const mAfter = resolveAfter(ancestor);
      if (mBefore === undefined || mAfter === undefined)
        return {
          status: "mount-changed",
          detail: "unresolvable mount for " + formatMountTarget(ancestor),
        };
      if (mountIdentity(mBefore) !== mountIdentity(mAfter))
        return {
          status: "mount-changed",
          detail: "mount changed for " + formatMountTarget(ancestor),
        };
      if (ancestor === watchPath) {
        if (!mAfter.root.startsWith("/"))
          return {
            status: "mount-changed",
            detail: "non-absolute mount root for " + formatMountTarget(watchPath),
          };
        watchedMounts.push({
          path: watchPath,
          mount: mAfter,
          fsRoot: append(mAfter.root, suffix(watchPath, mAfter.point)),
        });
      }
    }
  }

  // 4. Any new or changed same-device overlapping mount.
  for (const m of newOrChanged) {
    for (const watched of watchedMounts) {
      if (m.device !== watched.mount.device) continue;
      if (!m.root.startsWith("/"))
        return {
          status: "mount-changed",
          detail: "opaque same-device mount at " + formatMountTarget(m.point),
        };
      if (translate(watched.fsRoot, m.root, m.point) !== undefined)
        return {
          status: "mount-changed",
          detail: "same-device overlapping mount at " + formatMountTarget(m.point),
        };
    }
  }

  // B14: post-Git variant drops the global stacking/network/FUSE clause.
  if (mode === "post-git") return { status: "unchanged" };

  // 5. Pre-Git stacking/network/FUSE clause with F30 overlay layer scoping.
  for (const m of newOrChanged) {
    if (m.type === "overlay" || m.type === "overlayfs") {
      if (m.opaque || m.layers.length === 0)
        return {
          status: "mount-changed",
          detail: "opaque overlay mount at " + formatMountTarget(m.point),
        };
      for (const layer of m.layers) {
        if (!layer.path.startsWith("/"))
          return {
            status: "mount-changed",
            detail: "overlay mount with non-absolute layer at " + formatMountTarget(m.point),
          };
        const layerPath = lexical(layer.path);
        if (layerPath === null)
          return {
            status: "mount-changed",
            detail: "overlay mount with unresolvable layer at " + formatMountTarget(m.point),
          };
        const layerMount = resolveAfter(layerPath);
        if (layerMount === undefined || !layerMount.root.startsWith("/"))
          return {
            status: "mount-changed",
            detail: "overlay mount layer outside mount table at " + formatMountTarget(m.point),
          };
        const layerFsRoot = append(layerMount.root, suffix(layerPath, layerMount.point));
        for (const watched of watchedMounts) {
          if (
            under(watched.path, layerPath) ||
            under(layerPath, watched.path) ||
            (layerMount.device === watched.mount.device &&
              (under(watched.fsRoot, layerFsRoot) || under(layerFsRoot, watched.fsRoot)))
          )
            return {
              status: "mount-changed",
              detail: "overlapping overlay mount at " + formatMountTarget(m.point),
            };
        }
      }
      continue;
    }
    if (isNetworkOrNonOverlayStacking(m.type))
      return {
        status: "mount-changed",
        detail: "stacking/network/fuse mount changed: " + m.type,
      };
  }

  return { status: "unchanged" };
}
