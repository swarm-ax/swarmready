import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { inventorySmoke } from "../npm/inventory-smoke.ts";
import {
  childProcess,
  persistentFixtureRoot,
  restoreGitTemplate,
  spawn,
  testGitPath,
} from "../src/test/worktree-process.ts";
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

function command(
  exe: string,
  args: string[],
  expected = 0,
  commandEnv: NodeJS.ProcessEnv = env,
  cwd?: string,
): string {
  const result = childProcess.spawnSync(exe, args, {
    cwd,
    env: { ...commandEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, String(result.signal) + "\n" + result.stderr);
  assert.equal(result.status, expected, exe + " " + args.join(" ") + "\n" + result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function start(
  exe: string,
  args: string[],
  {
    ambientFd,
    slots = [30],
    commandEnv = env,
  }: {
    ambientFd?: number;
    slots?: number[];
    commandEnv?: NodeJS.ProcessEnv;
  } = {},
) {
  const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "pipe", "pipe"];
  if (ambientFd !== undefined) {
    for (const slot of slots) {
      while (stdio.length <= slot) stdio.push("ignore");
      stdio[slot] = ambientFd;
    }
  }
  const child = spawn(exe, args, {
    env: { ...commandEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
    stdio,
  });
  assert.ok(child.stderr !== null && child.stdout !== null);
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
  const { child, done } =
    mode === "protected-locks"
      ? start(probe, [mode, fixture, prefix])
      : start(fixture, ["lock-parent", prefix, ...(mode === "swap" ? ["swap"] : [])]);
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

function admissionContention(lockDir: string): (number | null)[] {
  const locks = readdirSync(lockDir).sort();
  assert.equal(locks.length, 2);
  assert.match(locks[0] ?? "", /^0-/u);
  assert.match(locks[1] ?? "", /^1-/u);
  return locks.map((name) => {
    const result = childProcess.spawnSync(
      process.platform === "darwin" ? fixture : "/usr/bin/flock",
      process.platform === "darwin"
        ? ["contend", join(lockDir, name)]
        : ["-n", "--", join(lockDir, name), "/bin/true"],
      { env, timeout: 1000 },
    );
    assert.ifError(result.error);
    return result.status;
  });
}

async function admissionReleases(lockDir: string): Promise<void> {
  const until = performance.now() + 2000;
  while (admissionContention(lockDir).some((status) => status !== 0)) {
    assert.ok(performance.now() < until, "Admission was not released when the holder exited");
    await delay(5);
  }
}

async function mutatorAdmission(parentDies: boolean): Promise<void> {
  const dir = mkdtempSync(join(persistentFixtureRoot(), "swarmready-admission-"));
  const fd = openSync("/dev/null", "r");
  const prefix = join(dir, "admitted");
  const { child, done } = start(probe, ["mutator-admission", fixture, dir], { ambientFd: fd });
  closeSync(fd);
  try {
    const [pid] = await readiness(prefix, done);
    assert.ok(Number(pid) > 1);
    const lockDir = join(dir, "locks");
    assert.deepEqual(admissionContention(lockDir), [1, 1]);
    if (parentDies) {
      assert.ok(child.kill("SIGKILL"));
      assert.deepEqual(await done, [null, "SIGKILL"]);
      assert.deepEqual(admissionContention(lockDir), [1, 1]);
    }
    writeFileSync(prefix + ".release", "");
    if (!parentDies) assert.deepEqual(await done, [0, null]);
    await admissionReleases(lockDir);
  } finally {
    release(child, prefix);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function nativeWitness(): Promise<void> {
  const dir = mkdtempSync(join(persistentFixtureRoot(), "swarmready-witness-"));
  const prefix = join(dir, "observer");
  const tempAlias =
    process.platform === "darwin" ? mkdtempSync("/private/tmp/swarmready-witness-") : undefined;
  const { child, done } = start(probe, ["native-witness", fixture, dir, tempAlias ?? ""]);
  try {
    await readiness(prefix, done);
    const witness = join(dir, "witness");
    const entries = readdirSync(witness);
    assert.equal(entries.length, 1);
    const file = entries[0] ?? "";
    assert.match(file, /^active-proc-global-/u);
    command(fixture, ["contend", join(witness, file)], 1);
    writeFileSync(prefix + ".release", "");
    assert.deepEqual(await done, [0, null]);
    assert.deepEqual(readdirSync(witness), []);
  } finally {
    release(child, prefix);
    if (tempAlias !== undefined) rmSync(tempAlias, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

async function mutatorSurvivor(): Promise<void> {
  const prefix = join(root, "mutator-survivor");
  const { child, done } = start(fixture, [
    "refuse-group-kill",
    probe,
    "mutator-survivor",
    fixture,
    prefix,
  ]);
  try {
    const [leader, leaf] = await readiness(prefix, done);
    assert.ok(leader !== undefined && leaf !== undefined && leader > 1 && leaf > 1);
    assert.deepEqual(await done, [0, null]);
    assert.equal(busy(prefix, "leader"), false, "leader exited");
    assert.equal(busy(prefix, "leaf"), true, "a real member still holds the witness lock");
    process.kill(leaf, "SIGKILL");
    await releases(prefix, ["leaf"]);
  } finally {
    release(child, prefix);
  }
}

function limitedProcEnvironment() {
  const lines = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
  const index = lines.findIndex((line) => line.split(" ")[4] === "/proc");
  const proc = lines[index];
  assert.ok(proc !== undefined && proc.includes(" - proc "), "Find the live proc mount");
  lines[index] = proc + ",hidepid=invisible";
  const mountinfo = join(root, "mountinfo");
  writeFileSync(mountinfo, lines.join("\n"));
  return { LD_PRELOAD: fixture + ".mountinfo.so", SWARMREADY_TEST_MOUNTINFO: mountinfo };
}

async function mutatorHidden(
  limitedProc: ReturnType<typeof limitedProcEnvironment>,
): Promise<void> {
  const dir = mkdtempSync(join(persistentFixtureRoot(), "swarmready-hidden-"));
  const prefix = join(dir, "hidden");
  const lockDir = join(dir, "locks");
  const commandEnv = { ...env, ...limitedProc, SWARMREADY_TEST_HIDE_LEAF_FILE: prefix + ".ready" };
  const { child, done } = start(probe, ["mutator-hidden", fixture, dir], { commandEnv });
  try {
    const [leader, leaf] = await readiness(prefix, done);
    assert.ok(Number(leader) > 1 && Number(leaf) > 1 && leader !== leaf);
    assert.deepEqual(await done, [0, null]);
    assert.equal(busy(prefix, "leader"), false, "the leader exited");
    assert.equal(busy(prefix, "leaf"), true, "the hidden peer remains alive");
    assert.deepEqual(admissionContention(lockDir), [1, 1]);
    writeFileSync(prefix + ".release", "");
    await admissionReleases(lockDir);
  } finally {
    release(child, prefix);
    try {
      if (existsSync(prefix + ".ready")) await releases(prefix, ["leaf"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function step7(limitedProc?: ReturnType<typeof limitedProcEnvironment>): Promise<void> {
  const git = await testGitPath();
  assert.ok(git !== undefined && git !== "", "Git is needed for Step 7");
  const path = join(root, "git-only");
  mkdirSync(path);
  symlinkSync(git, join(path, "git"));
  const gitEnv = { ...env, PATH: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const template = { commit: { message: "initial", files: { tracked: "hello\n" } } };
  const base = mkdtempSync(join(persistentFixtureRoot(), "swarmready-step7-"));
  try {
    const cases = ["remove", "dirty", "dispatch"];
    if (limitedProc !== undefined) cases.push("limited-proc");
    for (const name of cases) {
      const dir = join(base, name);
      const action = name === "limited-proc" ? "remove" : name;
      const probeEnv = name === "limited-proc" ? { ...gitEnv, ...limitedProc } : gitEnv;
      const repo = join(dir, "repo");
      const topic = join(dir, "topic");
      mkdirSync(dir, { mode: 0o700 });
      restoreGitTemplate(repo, template);
      const head = command(git, ["-C", repo, "rev-parse", "HEAD"], 0, gitEnv).trim();
      command(git, ["-C", repo, "worktree", "add", "-q", "--detach", topic, head], 0, gitEnv);
      if (action === "dirty") writeFileSync(join(topic, "tracked"), "edited\n");
      assert.equal(command(probe, ["step7", dir, head, action], 0, probeEnv), "step7 ok\n");
      if (action === "dispatch")
        assert.equal(command(probe, ["step7", dir, head, "reconcile"], 0, gitEnv), "step7 ok\n");
      assert.equal(existsSync(topic), action !== "remove");
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function configured(): Promise<void> {
  const dir = join(root, "configured");
  mkdirSync(dir, { mode: 0o700 });
  assert.equal(command(probe, ["configured", dir, fixture]), "configured ok\n");
  assert.ok(existsSync(join(dir, "overflow.ready")));
  await releases(join(dir, "overflow"), ["leader", "leaf"]);

  const file = join(dir, "witness.lock");
  const prefix = join(dir, "hook");
  writeFileSync(file, "", { mode: 0o600 });
  const fd = openSync("/dev/null", "r");
  const { child, done } = start(probe, ["configured-witness", fixture, dir], {
    ambientFd: fd,
    slots: [4, 42, 142],
  });
  closeSync(fd);
  try {
    const [pid] = await readiness(prefix, done);
    assert.ok(Number(pid) > 1);
    const argv = readFileSync("/proc/" + pid + "/cmdline", "utf8");
    assert.equal(argv.includes("fixture-environment-token"), false);
    assert.equal(argv.includes("x".repeat(32)), false);
    const contend = (status: number) =>
      command("/usr/bin/flock", ["-n", "--", file, "/bin/true"], status);
    contend(1);
    writeFileSync(prefix + ".release", "");
    assert.deepEqual(await done, [0, null]);
    contend(0);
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
  if (target === "darwin-arm64" || target.endsWith("-gnu")) {
    await nativeWitness();
    const scanner = join(root, "darwin-process");
    const control = join(root, "process-control");
    mkdirSync(control);
    const testSource = fileURLToPath(new URL("./darwin-process-fixture.c", import.meta.url));
    command(
      "/usr/bin/cc",
      ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", testSource, "-o", scanner],
      0,
      { PATH: "/usr/bin:/bin", TMPDIR: root },
    );
    assert.equal(command(scanner, [control]), "");
    const mounts = join(root, "darwin-mount");
    const mountSource = fileURLToPath(new URL("./darwin-mount-fixture.c", import.meta.url));
    command(
      "/usr/bin/cc",
      ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", mountSource, "-o", mounts],
      0,
      { PATH: "/usr/bin:/bin", TMPDIR: root },
    );
    assert.equal(command(mounts, [], 0, env, control), "");
  }
  peerSnapshot(cliPath === undefined ? undefined : resolve(cliPath));
  const setup = join(root, "setup.json");
  const owner = join(root, "owner.json");
  const excluded = join(root, "excluded");
  mkdirSync(excluded);
  writeFileSync(
    setup,
    JSON.stringify({
      version: 1,
      projectId: "transport",
      exclude: [],
      steps: [],
      commands: {
        setup: "setup",
        allocateRetry: "retry",
        inspectResource: "inspect",
        applyProfileAfterStop: "apply",
        releaseRetry: "release",
      },
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    owner,
    JSON.stringify({ retire: "auto", darwinProcessVisibility: "same-uid-visible" }),
    { mode: 0o600 },
  );
  assert.equal(
    command(probe, ["child-primitives", setup, owner, excluded]),
    "child-primitives ok\n",
  );
  for (const mode of ["round-trip", "bounds", "adapter", "rapid"]) {
    const expected = command(process.execPath, [source, mode, fixture]);
    assert.equal(command(probe, [mode, fixture]), expected);
    assert.equal(expected, mode + " ok\n");
  }
  for (const mode of ["emfile", "tail"]) command(fixture, [mode]);
  command(fixture, ["reap-only", join(root, "reap-only")]);
  const deferredExec = command(fixture, ["faults", join(root, "faults")]).trim();
  const groupSignal = command(fixture, ["zombie-group"]).trim();
  assert.match(groupSignal, /^lone leader group signal errno \d+$/u);
  for (const mode of ["deadline", "zero", "one", "signal", "adapter", "escaped"]) await group(mode);
  command(fixture, ["locks", join(root, "locks")]);
  for (const mode of ["same", "swap", "protected-locks"]) await inherited(mode);
  const mutatorTimeout = join(root, "mutator-timeout");
  assert.equal(command(probe, ["mutator", fixture, mutatorTimeout]), "mutator ok\n");
  assert.ok(existsSync(mutatorTimeout + ".ready"));
  await releases(mutatorTimeout, ["leader", "leaf"]);
  if (target.startsWith("linux-")) {
    const limitedProc = target.endsWith("-gnu") ? limitedProcEnvironment() : undefined;
    if (limitedProc !== undefined) {
      assert.equal(
        command(probe, ["mutator-clean", fixture], 0, { ...env, ...limitedProc }),
        "mutator-clean ok\n",
      );
      await mutatorHidden(limitedProc);
      for (const presence of ["present", "unknown"])
        assert.equal(
          command(probe, ["mutator-clean", fixture, "reject-first-probe"], 0, {
            ...env,
            ...limitedProc,
            SWARMREADY_TEST_FIRST_ABSENT_PROBE: presence,
          }),
          "mutator-clean ok\n",
        );
    }
    await mutatorAdmission(false);
    await mutatorAdmission(true);
    await mutatorSurvivor();
    await step7(limitedProc);
    await configured();
  } else if (target === "darwin-arm64") {
    await mutatorAdmission(false);
    await mutatorAdmission(true);
    assert.equal(command(probe, ["configured-platform", fixture]), "configured-platform ok\n");
  }
  const observations = [groupSignal];
  if (deferredExec !== "") observations.push(deferredExec);
  console.log(target + " POSIX transport ok (" + observations.join(", ") + ")");
} finally {
  rmSync(root, { recursive: true, force: true });
}
