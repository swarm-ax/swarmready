import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { gitFiles } from "./git.ts";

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
  "rules/",
  "tools/",
  "tsconfig.json",
];

export interface PackTarget {
  /** Workspace directory that `pnpm pack` builds, relative to the repository root. */
  directory: string;
  /** Archive name without its version: `swarm-ax-swarmready` for `swarm-ax-swarmready-1.2.3.tgz`. */
  archive: string;
  /** Key on `git ls-files --exclude-standard`, so generated and ignored files cannot move the key. */
  standardExcludes: boolean;
}

export const swarmreadyPack: PackTarget = {
  directory: "packages/swarmready",
  archive: "swarm-ax-swarmready",
  standardExcludes: false,
};
export const swarmreadyToolsPack: PackTarget = {
  directory: "packages/swarmready-tools",
  archive: "swarm-ax-swarmready-tools",
  standardExcludes: true,
};

function inputsFor(target: PackTarget): string[] {
  return [
    ...sharedInputs,
    `${target.directory}/`,
    `:(exclude)${target.directory}/dist/`,
    `:(exclude)${target.directory}/.pack/`,
  ];
}

const retention = 7 * 24 * 60 * 60 * 1000;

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
  const files = [
    ...new Set(
      gitFiles(root, [
        "--cached",
        "--others",
        ...(target.standardExcludes ? ["--exclude-standard"] : []),
        "--exclude=node_modules/",
        "--",
        ...inputsFor(target),
      ]),
    ),
  ].sort();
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

/** A truncated or corrupted gzip stream throws, so a damaged cache entry rebuilds instead of installing. */
async function intact(file: string): Promise<boolean> {
  try {
    return gunzipSync(await readFile(file)).length > 0;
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
  if (restored && (await intact(restoredTo))) return archive;
  if (restored) {
    // Drop the damaged entry and its copy. The build below publishes a verified replacement.
    await rm(restoredTo, { force: true });
    await rm(cached, { force: true });
  }
  const built = await build();
  if (
    built === archive &&
    (await intact(path.join(destination, built))) &&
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
