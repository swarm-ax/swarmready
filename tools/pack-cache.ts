import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { runCommand } from "./git.ts";

const sharedInputs = [
  ".gitattributes",
  ".gitignore",
  ".npmignore",
  ".npmrc",
  ".nvmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "LICENSE",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "rules",
  "templates",
  "tools",
  "tsconfig.json",
];

export interface PackTarget {
  /** Workspace directory that `pnpm pack` builds, relative to the repository root. */
  directory: string;
  /** Archive name without its version: `swarm-ax-swarmready` for `swarm-ax-swarmready-1.2.3.tgz`. */
  archive: string;
}

export const swarmreadyPack: PackTarget = {
  directory: "packages/swarmready",
  archive: "swarm-ax-swarmready",
};
export const swarmreadyToolsPack: PackTarget = {
  directory: "packages/swarmready-tools",
  archive: "swarm-ax-swarmready-tools",
};

const retention = 7 * 24 * 60 * 60 * 1000;

async function walk(
  root: string,
  relative: string,
  targetRoot: string,
  out: Set<string>,
): Promise<boolean> {
  const location = path.join(root, relative);
  const info = await lstat(location).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info === undefined) return true;
  if (info.isFile()) {
    out.add(relative.split(path.sep).join("/"));
    return true;
  }
  if (!info.isDirectory()) return false;
  for (const entry of await readdir(location)) {
    if (entry === "node_modules") continue;
    if (relative === targetRoot && (entry === "dist" || entry === ".pack")) continue;
    const child = path.posix.join(relative.split(path.sep).join("/"), entry);
    if (!(await walk(root, child, targetRoot, out))) return false;
  }
  return true;
}

async function key(root: string, target: PackTarget): Promise<string | undefined> {
  // A worktree can have a new root lockfile and still use an earlier installation.
  const installedLock = await readFile(path.join(root, "node_modules/.pnpm/lock.yaml"));
  const hash = createHash("sha256");
  hash.update(JSON.stringify(installedLock.length));
  hash.update(installedLock);
  hash.update(
    JSON.stringify([
      target.directory,
      target.archive,
      process.platform,
      process.arch,
      process.version,
      process.env.npm_config_user_agent,
    ]),
  );
  const collected = new Set<string>();
  for (const entry of [...sharedInputs, target.directory]) {
    if (!(await walk(root, entry, target.directory, collected))) return undefined;
  }
  const files = [...collected].sort();
  for (const file of files) {
    const location = path.join(root, file);
    const info = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info === undefined) continue;
    if (!info.isFile()) return undefined;
    const bytes = await readFile(location);
    hash.update(JSON.stringify([file, info.mode & 0o111, bytes.length]));
    hash.update(bytes);
  }
  return hash.digest("hex");
}

async function prune(cache: string): Promise<void> {
  const cutoff = Date.now() - retention;
  for (const entry of await readdir(cache)) {
    if (!/^(?:[a-f0-9]{64}\.tgz|\.write-[A-Za-z0-9]{6})$/u.test(entry)) continue;
    const location = path.join(cache, entry);
    const info = await lstat(location).catch(() => undefined);
    if (info !== undefined && info.mtimeMs < cutoff) {
      await rm(location, { recursive: true, force: true });
    }
  }
}

/** A valid gzip stream can still carry a non-tar payload; verify the tarball lists package/package.json. */
function intact(file: string): boolean {
  try {
    const result = runCommand("tar", ["-tzf", file], path.dirname(file));
    if (result.status !== 0) return false;
    return result.stdout
      .split(/\r?\n/u)
      .some((entry) => entry === "package/package.json" || entry === "./package/package.json");
  } catch {
    return false;
  }
}

export async function reusePack(
  root: string,
  destination: string,
  build: () => Promise<string>,
  target: PackTarget = swarmreadyPack,
): Promise<string> {
  if (process.env.CI === "true") return build();
  const digest = await key(root, target).catch(() => undefined);
  if (digest === undefined) return build();
  const manifest = JSON.parse(
    await readFile(path.join(root, target.directory, "package.json"), "utf8"),
  ) as { version: string };
  const archive = `${target.archive}-${manifest.version}.tgz`;
  const cacheHome = process.env.XDG_CACHE_HOME;
  const cache = path.join(
    cacheHome === undefined || cacheHome === "" ? path.join(homedir(), ".cache") : cacheHome,
    "swarmready-pack",
  );
  const cached = path.join(cache, `${digest}.tgz`);
  const restoredTo = path.join(destination, archive);
  const restored = await copyFile(cached, restoredTo).then(
    () => true,
    () => false,
  );
  if (restored && intact(restoredTo)) return archive;
  if (restored) {
    // Drop the damaged copy and try dropping the cached entry; read-only caches must still rebuild.
    await rm(restoredTo, { force: true });
    await rm(cached, { force: true }).catch(() => {});
  }
  const built = await build();
  if (
    built === archive &&
    intact(path.join(destination, built)) &&
    (await key(root, target).catch(() => undefined)) === digest
  ) {
    // Publish via a same-filesystem rename. Independent worktrees can race on a cache miss.
    await mkdir(cache, { recursive: true, mode: 0o700 })
      .then(async () => {
        const staging = await mkdtemp(path.join(cache, ".write-"));
        try {
          const candidate = path.join(staging, archive);
          await copyFile(path.join(destination, built), candidate);
          await rename(candidate, cached);
          await prune(cache);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      })
      .catch(() => {});
  }
  return built;
}
