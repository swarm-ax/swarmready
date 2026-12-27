import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { inventorySmoke } from "../npm/inventory-smoke.ts";
import { childProcess, spawn } from "../src/test/worktree-process.ts";
import { peerGitFlag } from "../src/worktree/identity-worker.ts";

const [directory = "", target = "", cliPath] = process.argv.slice(2);
assert.ok(directory && target, "Pass the fixture directory and target.");
const probe = resolve(directory, "probe-" + target);
const fixture = resolve(directory, "fixture-" + target);
const source = fileURLToPath(new URL("../native-posix-probe.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "transport-"));
const env = {
  PATH: join(root, "empty-path"),
  TMPDIR: join(root, "unavailable"),
  AGENT_EVIDENCE_ROOT_WITHIN: root,
};

function command(exe: string, args: string[], expected = 0): string {
  const result = childProcess.spawnSync(exe, args, { env, encoding: "utf8", timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, expected, exe + " " + args.join(" ") + "\n" + result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function start(exe: string, args: string[]) {
  const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  child.stdout.resume();
  const done = once(child, "close", { signal: AbortSignal.timeout(10000) }).then(() => {
    assert.equal(stderr, "");
    return [child.exitCode, child.signalCode] as const;
  });
  // Both the readiness and exit paths consume the same result.
  void done.catch(() => undefined);
  return { child, done };
}

async function readiness(prefix: string, done: Promise<unknown>): Promise<number[]> {
  const file = prefix + ".ready";
  const wait = Symbol("wait");
  const until = performance.now() + 2000;
  while (!existsSync(file)) {
    if (performance.now() >= until) throw new Error("Fixture did not publish readiness.");
    const status = await Promise.race([done, delay(5, wait)]);
    assert.ok(status === wait || existsSync(file), "Fixture exited before readiness");
  }
  return readFileSync(file, "utf8").trim().split(" ").map(Number);
}

function busy(prefix: string, name: string): boolean {
  const result = childProcess.spawnSync(fixture, ["busy", prefix, name], { env, timeout: 1000 });
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 2, result.stderr.toString());
  return result.status === 2;
}

async function releases(prefix: string, names: string[]): Promise<void> {
  const deadline = performance.now() + 1000;
  while (names.some((name) => busy(prefix, name))) {
    assert.ok(performance.now() < deadline, "Fixture kept its process locks after cancellation");
    await delay(5);
  }
}

function release(child: ReturnType<typeof spawn>, prefix: string): void {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  writeFileSync(prefix + ".release", "");
}

async function group(mode: string): Promise<void> {
  const prefix = join(root, mode);
  const { child, done } = start(probe, ["group", fixture, prefix, mode]);
  try {
    const [leader, leaf] = await readiness(prefix, done);
    assert.ok(Number(leader) > 1 && Number(leaf) > 1 && leader !== leaf && leader !== child.pid);
    if (mode === "signal") {
      assert.ok(busy(prefix, "leader") && busy(prefix, "leaf"));
      assert.ok(child.kill("SIGTERM"));
    }
    const status = await Promise.race([done, delay(1500, null, { ref: false })]);
    assert.deepEqual(status, mode === "signal" ? [null, "SIGTERM"] : [0, null]);
    if (mode === "escaped") {
      assert.ok(busy(prefix, "leaf"));
      writeFileSync(prefix + ".release", "");
    }
    // A zombie can retain its PID but cannot hold these locks.
    await releases(prefix, ["leader", "leaf"]);
  } finally {
    release(child, prefix);
  }
}

async function inherited(mode: string): Promise<void> {
  const prefix = join(root, mode);
  const { child, done } = start(fixture, [
    "lock-parent",
    prefix,
    ...(mode === "swap" ? ["swap"] : []),
  ]);
  try {
    const [pid] = await readiness(prefix, done);
    assert.ok(Number(pid) > 1 && pid !== child.pid);
    assert.ok(child.kill("SIGKILL"));
    assert.deepEqual(await done, [null, "SIGKILL"]);
    assert.ok(busy(prefix, "lock-a") && busy(prefix, "lock-b"));
    writeFileSync(prefix + ".release", "");
    await releases(prefix, ["lock-a", "lock-b"]);
  } finally {
    release(child, prefix);
  }
}

function peerSnapshot(cli: string | undefined): void {
  const paths = ["file", "directory", "symlink", "empty", "missing"].map((name) =>
    join(root, name),
  );
  const [file, directory, symlink, empty] = paths.map((path) => join(path, ".git"));
  assert.ok(
    file !== undefined && directory !== undefined && symlink !== undefined && empty !== undefined,
  );
  for (const path of paths.slice(0, -1)) mkdirSync(path);
  mkdirSync(directory);
  symlinkSync(file, symlink);
  const data = Buffer.from([0x67, 0x69, 0x74, 0, 0xff, 10]);
  writeFileSync(file, data);
  writeFileSync(empty, "");

  const hex = paths.map((path) => Buffer.from(path).toString("hex"));
  const args = ["peer-snapshot", fixture, ...hex];
  const reference = JSON.parse(command(process.execPath, [source, ...args])) as {
    status: string;
    contentHex?: string;
  }[];
  assert.deepEqual(
    reference.map((entry) => entry.status),
    ["file", "dir", "symlink", "file", "missing"],
  );
  assert.equal(reference[0]?.contentHex, data.toString("hex"));
  assert.equal(reference[3]?.contentHex, "");
  assert.deepEqual(JSON.parse(command(probe, args)), reference);
  if (cli !== undefined)
    assert.deepEqual(JSON.parse(command(cli, [peerGitFlag, ...hex])), reference);

  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
  const invalidPath = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]).toString("hex");
  for (const path of [hex[0] ?? "", invalidPath]) {
    assert.equal(command(probe, ["peer-snapshot", fixture, path]), "incomplete peer snapshot\n");
  }
}

try {
  chmodSync(probe, 0o700);
  chmodSync(fixture, 0o700);
  if (cliPath !== undefined) {
    const cli = resolve(cliPath);
    chmodSync(cli, 0o700);
    const reply = JSON.parse(command(cli, ["worktree", "contract", "--json"])) as { ok: boolean };
    assert.equal(reply.ok, true);
    if (target.endsWith("-musl"))
      await inventorySmoke(cli, fileURLToPath(new URL("../src/cli.ts", import.meta.url)));
  }
  peerSnapshot(cliPath === undefined ? undefined : resolve(cliPath));
  for (const mode of ["round-trip", "bounds", "adapter", "rapid"]) {
    const expected = command(process.execPath, [source, mode, fixture]);
    assert.equal(command(probe, [mode, fixture]), expected);
    assert.equal(expected, mode + " ok\n");
  }
  for (const mode of ["emfile", "tail"]) command(fixture, [mode]);
  const deferredExec = command(fixture, ["faults", join(root, "faults")]).trim();
  const groupSignal = command(fixture, ["zombie-group"]).trim();
  assert.match(groupSignal, /^lone leader group signal errno \d+$/u);
  for (const mode of ["deadline", "zero", "one", "signal", "adapter", "escaped"]) await group(mode);
  for (const mode of ["same", "swap"]) await inherited(mode);
  const observations = [groupSignal];
  if (deferredExec !== "") observations.push(deferredExec);
  console.log(target + " POSIX transport ok (" + observations.join(", ") + ")");
} finally {
  rmSync(root, { recursive: true, force: true });
}
