import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { runCommand } from "./git.ts";
import { reusePack, swarmreadyToolsPack } from "./pack-cache.ts";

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
      await writeFile(path.join(destination, archive), gzipSync(String(builds)));
      return archive;
    });
    return gunzipSync(await readFile(path.join(destination, name))).toString();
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

void test("tools pack cache keys on its package bytes and rebuilds a damaged entry", async (t) => {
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
    "/packages/swarmready-tools/dist/\n*.generated.ts\n",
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
        await writeFile(path.join(destination, archive), gzipSync(String(builds)));
        return archive;
      },
      swarmreadyToolsPack,
    );
    assert.equal(name, archive);
    return gunzipSync(await readFile(path.join(destination, name))).toString();
  }

  assert.equal(await run(), "1");
  assert.equal(await run(), "1");
  // Ignored build output, such as a generated registry, must not move the key.
  await writeFile(path.join(tools, "src/registry.generated.ts"), "generated");
  await mkdir(path.join(tools, "dist"));
  await writeFile(path.join(tools, "dist/cli.js"), "built");
  assert.equal(await run(), "1");
  await writeFile(source, "second");
  assert.equal(await run(), "2");
  // Truncated cache entries fail closed: the next run rebuilds and republishes a valid archive.
  const entries = (await readdir(path.join(cache, "swarmready-pack"))).filter((file) =>
    file.endsWith(".tgz"),
  );
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    const damaged = path.join(cache, "swarmready-pack", entry);
    await writeFile(damaged, (await readFile(damaged)).subarray(0, 8));
  }
  assert.equal(await run(), "3");
  assert.equal(await run(), "3");
});
