import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { runCommand } from "./git.ts";
import { reusePack, swarmreadyToolsPack } from "./pack-cache.ts";

async function writeTarball(target: string, marker: string): Promise<void> {
  const staging = await mkdtemp(path.join(os.tmpdir(), "swarmready-pack-fixture-"));
  try {
    await mkdir(path.join(staging, "package"));
    await writeFile(path.join(staging, "package/package.json"), JSON.stringify({ marker }));
    const result = runCommand("tar", ["-czf", target, "-C", staging, "package"], staging);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function readTarballMarker(archive: string): string {
  const result = runCommand(
    "tar",
    ["-xOzf", archive, "package/package.json"],
    path.dirname(archive),
  );
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as { marker: string }).marker;
}

void test("pack cache follows worktree bytes and preserves fresh CI builds", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "swarmready-pack-cache-test-"));
  const previous = { CI: process.env.CI, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temp, { recursive: true, force: true });
  });
  delete process.env.CI;
  process.env.XDG_CACHE_HOME = path.join(temp, "cache");
  const root = path.join(temp, "repo");
  await mkdir(path.join(root, "packages/swarmready"), { recursive: true });
  await mkdir(path.join(root, "rules"));
  await mkdir(path.join(root, "node_modules/.pnpm"), { recursive: true });
  const installedLock = path.join(root, "node_modules/.pnpm/lock.yaml");
  await writeFile(installedLock, "installation one");
  const git = (...args: string[]) => {
    const result = runCommand("git", args, root);
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "--quiet");
  await writeFile(path.join(root, "packages/swarmready/package.json"), '{"version":"1.2.3"}');
  const source = path.join(root, "rules", "example.md");
  await writeFile(source, "first");
  git("add", "packages", "rules");
  const archive = "swarm-ax-swarmready-1.2.3.tgz";
  let builds = 0;
  async function run(): Promise<string> {
    const destination = await mkdtemp(path.join(temp, "consumer-"));
    const name = await reusePack(root, destination, async () => {
      builds++;
      await writeTarball(path.join(destination, archive), String(builds));
      return archive;
    });
    return readTarballMarker(path.join(destination, name));
  }

  assert.equal(await run(), "1");
  assert.equal(await run(), "1");
  await writeFile(source, "dirty");
  assert.equal(await run(), "2");
  const untracked = path.join(root, "rules", "untracked.md");
  await writeFile(untracked, "new");
  assert.equal(await run(), "3");
  await rm(untracked);
  assert.equal(await run(), "2");
  await rm(source);
  assert.equal(await run(), "4");
  await writeFile(installedLock, "installation two");
  assert.equal(await run(), "5");
  process.env.CI = "true";
  assert.equal(await run(), "6");
});

void test("tools pack cache keys on all package sources and rebuilds invalid tarballs", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "swarmready-tools-pack-cache-test-"));
  const previous = { CI: process.env.CI, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temp, { recursive: true, force: true });
  });
  delete process.env.CI;
  const cache = path.join(temp, "cache");
  process.env.XDG_CACHE_HOME = cache;
  const root = path.join(temp, "repo");
  const tools = path.join(root, "packages/swarmready-tools");
  await mkdir(path.join(tools, "src"), { recursive: true });
  await mkdir(path.join(root, "packages/swarmready"), { recursive: true });
  await mkdir(path.join(root, "node_modules/.pnpm"), { recursive: true });
  await writeFile(path.join(root, "node_modules/.pnpm/lock.yaml"), "installation");
  await writeFile(path.join(tools, "package.json"), '{"version":"0.0.0"}');
  await writeFile(path.join(root, "packages/swarmready/package.json"), '{"version":"1.2.3"}');
  await writeFile(
    path.join(root, ".gitignore"),
    "/packages/swarmready-tools/dist/\npackages/swarmready-tools/src/ignored.ts\n",
  );
  const source = path.join(tools, "src/main.ts");
  await writeFile(source, "first");
  for (const args of [
    ["init", "--quiet"],
    ["add", "."],
  ]) {
    const result = runCommand("git", args, root);
    assert.equal(result.status, 0, result.stderr);
  }
  const archive = "swarm-ax-swarmready-tools-0.0.0.tgz";
  let builds = 0;
  async function run(): Promise<string> {
    const destination = await mkdtemp(path.join(temp, "consumer-"));
    const name = await reusePack(
      root,
      destination,
      async () => {
        builds++;
        await writeTarball(path.join(destination, archive), String(builds));
        return archive;
      },
      swarmreadyToolsPack,
    );
    assert.equal(name, archive);
    return readTarballMarker(path.join(destination, name));
  }

  assert.equal(await run(), "1");
  assert.equal(await run(), "1");
  // Build output directories (dist/, .pack/) must not move the key.
  await mkdir(path.join(tools, "dist"));
  await writeFile(path.join(tools, "dist/cli.js"), "built");
  await mkdir(path.join(tools, ".pack"));
  await writeFile(path.join(tools, ".pack/manifest.json"), "{}");
  assert.equal(await run(), "1");
  // Git-ignored source files under src/ are still compiled by build.ts and must invalidate the key.
  await writeFile(path.join(tools, "src/ignored.ts"), "export const extra = 1;\n");
  assert.equal(await run(), "2");
  await writeFile(source, "second");
  assert.equal(await run(), "3");
  // A valid gzip stream whose payload is not a valid tarball fails closed and rebuilds.
  const entries = (await readdir(path.join(cache, "swarmready-pack"))).filter((file) =>
    file.endsWith(".tgz"),
  );
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    await writeFile(path.join(cache, "swarmready-pack", entry), gzipSync("not a tar archive"));
  }
  assert.equal(await run(), "4");
  assert.equal(await run(), "4");
  // Truncated cache entries also fail closed and rebuild.
  for (const entry of entries) {
    const damaged = path.join(cache, "swarmready-pack", entry);
    await writeFile(damaged, (await readFile(damaged)).subarray(0, 8));
  }
  assert.equal(await run(), "5");
  assert.equal(await run(), "5");
});

void test("pack cache falls back to a fresh build when tar is unavailable", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "swarmready-pack-cache-notar-"));
  const previous = {
    CI: process.env.CI,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    PATH: process.env.PATH,
  };
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temp, { recursive: true, force: true });
  });
  delete process.env.CI;
  process.env.XDG_CACHE_HOME = path.join(temp, "cache");
  const root = path.join(temp, "repo");
  const tools = path.join(root, "packages/swarmready-tools");
  await mkdir(path.join(tools, "src"), { recursive: true });
  await mkdir(path.join(root, "node_modules/.pnpm"), { recursive: true });
  await writeFile(path.join(root, "node_modules/.pnpm/lock.yaml"), "installation");
  await writeFile(path.join(tools, "package.json"), '{"version":"0.0.0"}');
  await writeFile(path.join(tools, "src/main.ts"), "export const ok = true;\n");
  const archive = "swarm-ax-swarmready-tools-0.0.0.tgz";
  const emptyBin = path.join(temp, "empty-bin");
  await mkdir(emptyBin);
  process.env.PATH = emptyBin;
  let builds = 0;
  async function run(): Promise<string> {
    const destination = await mkdtemp(path.join(temp, "consumer-"));
    return reusePack(
      root,
      destination,
      async () => {
        builds++;
        await writeFile(path.join(destination, archive), "built");
        return archive;
      },
      swarmreadyToolsPack,
    );
  }
  assert.equal(await run(), archive);
  assert.equal(await run(), archive);
  assert.equal(builds, 2);
});

void test("pack cache still rebuilds when a read-only cache holds a damaged entry", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "swarmready-pack-cache-ro-"));
  const cacheDir = path.join(temp, "cache", "swarmready-pack");
  const previous = { CI: process.env.CI, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  t.after(async () => {
    await chmod(cacheDir, 0o700).catch(() => {});
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(temp, { recursive: true, force: true });
  });
  delete process.env.CI;
  process.env.XDG_CACHE_HOME = path.join(temp, "cache");
  const root = path.join(temp, "repo");
  const tools = path.join(root, "packages/swarmready-tools");
  await mkdir(path.join(tools, "src"), { recursive: true });
  await mkdir(path.join(root, "node_modules/.pnpm"), { recursive: true });
  await writeFile(path.join(root, "node_modules/.pnpm/lock.yaml"), "installation");
  await writeFile(path.join(tools, "package.json"), '{"version":"0.0.0"}');
  await writeFile(path.join(tools, "src/main.ts"), "export const ok = true;\n");
  const archive = "swarm-ax-swarmready-tools-0.0.0.tgz";
  let builds = 0;
  async function run(): Promise<string> {
    const destination = await mkdtemp(path.join(temp, "consumer-"));
    const name = await reusePack(
      root,
      destination,
      async () => {
        builds++;
        await writeTarball(path.join(destination, archive), String(builds));
        return archive;
      },
      swarmreadyToolsPack,
    );
    return readTarballMarker(path.join(destination, name));
  }

  assert.equal(await run(), "1");
  const entries = (await readdir(cacheDir)).filter((file) => file.endsWith(".tgz"));
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    await writeFile(path.join(cacheDir, entry), gzipSync("not a tar archive"));
  }
  await chmod(cacheDir, 0o500);
  assert.equal(await run(), "2");
  assert.equal(builds, 2);
});
