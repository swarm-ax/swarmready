import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

await test(
  "actionlint reports an invalid workflow and stays silent after repair",
  {
    skip: process.env.SWARMREADY_ACTIONLINT_IT !== "1",
  },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "actionlint-fixture-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, ".git"));
    await mkdir(path.join(root, ".github/workflows"), { recursive: true });
    const file = path.join(root, ".github/workflows/test.yml");
    const source =
      "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    const runner = fileURLToPath(new URL("../actionlint.ts", import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [runner, ...args], { cwd: root, encoding: "utf8" });

    await writeFile(file, source.replace("run:", "invalid-key:"));
    const red = run();
    assert.equal(red.status, 1, red.stderr);
    assert.match(
      red.stderr,
      /\.github\/workflows\/test\.yml:6:\d+:.*step must run script.*run node tools\/lint-checks\/actionlint\.ts/u,
    );

    const invalidSteps = Array.from({ length: 13 }, () => "      - invalid-key: echo bad");
    await writeFile(file, source.replace("      - run: echo ok", invalidSteps.join("\n")));
    const compact = run();
    assert.equal(compact.status, 1, compact.stderr);
    const lines = compact.stderr.trim().split("\n");
    assert.equal(lines.length, 11);
    assert.ok(lines.every((line) => line.length <= 200));
    assert.match(lines[10] ?? "", /[1-9]\d* findings omitted.*--full/u);

    const full = run("--full");
    assert.equal(full.status, 1, full.stderr);
    assert.ok(full.stderr.trim().split("\n").length > lines.length);
    assert.doesNotMatch(full.stderr, /findings omitted/u);

    await writeFile(file, source.replace("ubuntu-latest", "x".repeat(300)));
    const truncated = run();
    assert.equal(truncated.status, 1, truncated.stderr);
    assert.match(truncated.stderr, /1 line truncated.*--full/u);
    assert.doesNotMatch(truncated.stderr, /findings omitted/u);

    const cache = path.join(root, "cache");
    const stale = path.join(cache, ".run-stale");
    const fresh = path.join(cache, ".run-fresh");
    await mkdir(stale, { recursive: true });
    await mkdir(fresh);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(stale, old, old);
    const fetchFailure = path.join(root, "no-network.mjs");
    await writeFile(
      fetchFailure,
      'globalThis.fetch = async () => { throw new Error("offline"); };',
    );
    const offline = spawnSync(process.execPath, ["--import", fetchFailure, runner], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, SWARMREADY_ACTIONLINT_CACHE: cache },
      timeout: 10_000,
    });
    assert.equal(offline.status, 1, offline.stderr);
    assert.match(
      offline.stderr,
      /https:\/\/github.com\/rhysd\/actionlint\/releases\/download\/v1\.7\.12\/actionlint_1\.7\.12_\w+\.tar\.gz.*cache/u,
    );
    assert.ok(offline.stderr.includes(JSON.stringify(cache)));
    await assert.rejects(stat(stale), { code: "ENOENT" });
    assert.ok((await stat(fresh)).isDirectory());

    await writeFile(file, source);
    const green = run();
    assert.equal(green.status, 0, green.stderr);
    assert.equal(green.stdout + green.stderr, "");

    // A replaced, symlinked, or FIFO cached executable is never run or hung on:
    // the runner re-extracts the pinned archive and still reports the invalid step.
    const defaultCache =
      process.env.SWARMREADY_ACTIONLINT_CACHE ??
      path.join(homedir(), ".cache", "swarmready-actionlint");
    const platform = `${process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
    const archive = `actionlint_1.7.12_${platform}.tar.gz`;
    assert.ok((await readdir(defaultCache)).includes(archive));
    await copyFile(path.join(defaultCache, archive), path.join(cache, archive));
    const cachedRun = () =>
      spawnSync(process.execPath, [runner], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, SWARMREADY_ACTIONLINT_CACHE: cache },
        timeout: 10_000,
      });
    const seeded = cachedRun();
    assert.equal(seeded.status, 0, seeded.stderr);
    const binary = path.join(cache, `actionlint_1.7.12_${platform}`);
    const pinned = await readFile(binary);
    const fake = path.join(root, "fake-actionlint");
    await writeFile(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(file, source.replace("run:", "invalid-key:"));
    for (const tamper of [
      () => copyFile(fake, binary),
      async () => {
        await rm(binary);
        await symlink(fake, binary);
      },
      async () => {
        await rm(binary);
        const mkfifo = spawnSync("mkfifo", [binary], { encoding: "utf8" });
        assert.equal(mkfifo.status, 0, mkfifo.error?.message ?? mkfifo.stderr);
      },
    ]) {
      await tamper();
      const tampered = cachedRun();
      assert.equal(tampered.status, 1, tampered.stderr);
      assert.match(tampered.stderr, /step must run script/u);
      assert.deepEqual(await readFile(binary), pinned);
    }

    const execTemp = path.join(root, "exec-temp");
    const staleTemp = path.join(execTemp, "swarmready-actionlint-AbCd12");
    const freshTemp = path.join(execTemp, "swarmready-actionlint-EfGh34");
    await mkdir(staleTemp, { recursive: true });
    await mkdir(freshTemp);
    await utimes(staleTemp, old, old);
    const attempts = path.join(root, "exec-attempts");
    const noexec = path.join(root, "noexec.mjs");
    await writeFile(
      noexec,
      `
      import childProcess from "node:child_process";
      import { appendFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = childProcess.spawnSync;
      childProcess.spawnSync = (file, ...args) => {
        appendFileSync(${JSON.stringify(attempts)}, file + "\\n");
        if (file.startsWith(${JSON.stringify(execTemp + path.sep)}))
          return { error: Object.assign(new Error("Permission denied"), { code: "EACCES" }) };
        return spawn(file, ...args);
      };
      syncBuiltinESMExports();`,
    );
    const fallback = spawnSync(process.execPath, ["--import", noexec, runner], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, SWARMREADY_ACTIONLINT_CACHE: cache, SWARMREADY_TEST_TMPDIR: execTemp },
      timeout: 10_000,
    });
    assert.equal(fallback.status, 1, fallback.stderr);
    assert.match(fallback.stderr, /step must run script/u);
    const launched = (await readFile(attempts, "utf8")).trimEnd().split("\n");
    assert.deepEqual(
      launched.map((file) => path.dirname(path.dirname(file))),
      [execTemp, cache],
    );
    for (const file of launched) await assert.rejects(stat(path.dirname(file)), { code: "ENOENT" });
    assert.deepEqual(await readdir(execTemp), [path.basename(freshTemp)]);
  },
);

await test("actionlint silently skips repositories without workflow files", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "actionlint-no-workflows-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = fileURLToPath(new URL("../actionlint.ts", import.meta.url));
  const fetchFailure = path.join(root, "no-network.mjs");
  const cache = path.join(root, "cache");
  await writeFile(fetchFailure, 'globalThis.fetch = async () => { throw new Error("offline"); };');
  const run = () =>
    spawnSync(process.execPath, ["--import", fetchFailure, runner], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, SWARMREADY_ACTIONLINT_CACHE: cache },
      timeout: 10_000,
    });
  for (const setup of [
    async () => {},
    async () => mkdir(path.join(root, ".github/workflows"), { recursive: true }),
    async () => writeFile(path.join(root, ".github/workflows/readme.txt"), "not a workflow"),
  ]) {
    await setup();
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    await assert.rejects(stat(cache), { code: "ENOENT" });
  }
});

await test("actionlint offline guidance names the default cache and one rerun command", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "actionlint-offline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runner = fileURLToPath(new URL("../actionlint.ts", import.meta.url));
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  await writeFile(path.join(root, ".github/workflows/test.yml"), "on: push\n");
  const fetchFailure = path.join(root, "no-network.mjs");
  await writeFile(fetchFailure, 'globalThis.fetch = async () => { throw new Error("offline"); };');
  const env = { ...process.env };
  delete env.SWARMREADY_ACTIONLINT_CACHE;
  const defaultOffline = spawnSync(process.execPath, ["--import", fetchFailure, runner], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, HOME: root },
    timeout: 10_000,
  });
  assert.equal(defaultOffline.status, 1, defaultOffline.stderr);
  assert.ok(defaultOffline.stderr.includes(path.join(root, ".cache", "swarmready-actionlint")));
  assert.equal(defaultOffline.stderr.trimEnd().split("\n").length, 1);
  assert.equal(defaultOffline.stderr.match(/node tools\/lint-checks\/actionlint\.ts/gu)?.length, 1);
  assert.doesNotMatch(defaultOffline.stderr, /with tar/u);
});

await test("configures the timeout for every offline download attempt", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "actionlint-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".github/workflows"), { recursive: true });
  await writeFile(path.join(root, ".github/workflows/test.yml"), "on: push\n");
  const mock = path.join(root, "mock.mjs");
  await writeFile(
    mock,
    'const original = AbortSignal.timeout; AbortSignal.timeout = (ms) => { if (ms !== 9000) throw new Error(`wrong timeout ${ms}`); return original(ms); }; globalThis.fetch = async () => { throw new Error("offline"); };',
  );
  const runner = fileURLToPath(new URL("../actionlint.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", mock, runner], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      SWARMREADY_ACTIONLINT_CACHE: path.join(root, "cache"),
      SWARMREADY_ACTIONLINT_TIMEOUT_MS: "9000",
    },
    timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /offline/u);
  assert.match(result.stderr, /SWARMREADY_ACTIONLINT_TIMEOUT_MS/u);
});
