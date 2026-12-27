import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { childProcess, execFileSync, spawn, withTestGit } from "../test/worktree-process.ts";
import { requireProgram, shellProgram } from "./git-program.ts";
import { launchObserver, protectTransports } from "./git.ts";
import { superviseProcess } from "./supervise-process.ts";

function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "supervise-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
  git("init", "-q", "-b", "main");
  return { dir, git };
}

void test("expired budgets create no file and launch no child", async (t) => {
  const create = t.mock.method(fs, "mkdtempSync");
  const launch = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  try {
    for (const timeout of [0, -1, Number.MIN_VALUE, Number.NaN, Infinity, -Infinity, 2 ** 31])
      for (const native of [true, false])
        assert.equal(
          await superviseProcess(shellProgram(), ["-c", "exit 0"], timeout, native),
          undefined,
        );
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("rejectStderr rejects even one byte after stdout closes", async () => {
  const args = ["-c", "exec 1>&-; printf x >&2"];
  assert.equal((await superviseProcess(shellProgram(), args))?.length, 0);
  assert.equal(
    await superviseProcess(shellProgram(), args, 2000, false, { rejectStderr: true }),
    undefined,
  );
});

void test(
  "rejectStderr keeps unreadable non-ignored directory in ignored listing",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const { dir } = fixture(t);
    const sub = join(dir, "sub");
    fs.mkdirSync(sub);
    fs.writeFileSync(join(dir, ".gitignore"), "*.log\n");
    fs.writeFileSync(join(sub, "important.log"), "evidence");
    fs.chmodSync(sub, 0);
    try {
      const args = [
        "-C",
        dir,
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ];
      const direct = childProcess.spawnSync("git", args);
      assert.equal(direct.status, 0);
      assert.equal(direct.stdout.length, 0);
      assert.ok(direct.stderr.length);
      assert.equal(
        await withTestGit((git) =>
          superviseProcess(requireProgram(git), args, 2000, false, {
            rejectStderr: true,
          }),
        ),
        undefined,
      );
    } finally {
      fs.chmodSync(sub, 0o700);
    }
  },
);

void test("bounded stdin preserves NULs and rejects excess before launch", async () => {
  const run = (input: Buffer) =>
    superviseProcess(shellProgram(), ["-c", "cat"], 5000, false, { input, rejectStderr: true });
  const input = Buffer.from("a\0b\0");
  assert.deepEqual(await run(input), input);
  assert.deepEqual(
    await superviseProcess(shellProgram(), ["-c", "cat"], 2000, false, { input }),
    input,
  );
  const limit = 16 * 1024 * 1024;
  assert.equal((await run(Buffer.alloc(limit)))?.length, limit);
  assert.equal(
    await superviseProcess(shellProgram(), ["-c", "cat >/dev/null"], 2000, false, {
      input: Buffer.alloc(limit + 1),
    }),
    undefined,
  );
});

void test("WL-git-removal-failed remove-failed exits 1 without --json", () => {
  const source = `
    const { registry } = await import(new URL("../registry.generated.ts",process.argv[1]));
    const { ToolResult, ToolError } = await import(new URL("../shared/output.ts",process.argv[1]));
    const { main } = await import(new URL("../main.ts",process.argv[1]));
    registry.find(t=>t.schema.name==="worktree").run=()=>new ToolResult([{reason:"remove-failed"}],"keep",new ToolError("remove-failed","Removal failed.","Retry."));
    await main(["worktree","retire"]);
  `;
  const result = childProcess.spawnSync(process.execPath, ["-e", source, import.meta.url], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^remove-failed /u);
});

function stat(pid: number) {
  try {
    const raw = fs.readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    const end = raw.lastIndexOf(") ");
    if (end === -1) return undefined;
    const fields = raw.slice(end + 2).split(" ");
    if (fields[0] !== "Z" && fields[0] !== "X")
      return { parent: Number(fields[1]), group: Number(fields[2]) };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ESRCH") throw error;
  }
  return undefined;
}

for (const gitChild of [false, true])
  for (const signal of [undefined, "SIGINT", "SIGTERM", "SIGHUP"] as const)
    void test(
      (gitChild ? "git worktree remove → git status" : "shell → grandchild") +
        " stops group on " +
        (signal ?? "deadline"),
      { skip: process.platform !== "linux", timeout: 10000 },
      async (t) => {
        const { dir, git } = fixture(t);
        const ready = join(dir, "ready");
        const script = join(dir, "block");
        fs.writeFileSync(
          script,
          "#!/bin/sh\n" +
            (gitChild ? 'case "$PWD" in */tree) ;; *) exit 1;; esac\n' : "") +
            'echo $$ > "$0.tmp" && mv "$0.tmp" "' +
            ready +
            '"\nexec sleep 15\n',
          { mode: 0o700 },
        );
        if (gitChild) {
          git(
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@localhost",
            "commit",
            "--allow-empty",
            "-qm",
            "init",
          );
          git("worktree", "add", "--detach", "tree");
          git("config", "core.fsmonitor", script);
        }
        const args = gitChild
          ? ["-C", dir, "worktree", "remove", "tree"]
          : ["-c", ' "$1" & wait', "test", script];
        const source = `
    const {superviseProcess}=await import(new URL("./supervise-process.ts",process.argv[1]));
    const {shellProgram,withGitSelection,gitProgram}=await import(new URL("./git-program.ts",process.argv[1]));
    const supervise=(program)=>superviseProcess(program,JSON.parse(process.argv[2]),${signal ? "5000" : "1000"});
    const result=await ${gitChild ? "withGitSelection(()=>supervise(gitProgram()))" : "supervise(shellProgram())"};
    if(result!==undefined) process.exitCode=1;
  `;
        const watcher = fs.watch(dir);
        t.after(() => watcher.close());
        const published = new Promise<void>((resolve) => {
          watcher.on("change", (_event, name) => {
            if (name === "ready") resolve();
          });
        });
        const runner = spawn(process.execPath, [
          "-e",
          source,
          import.meta.url,
          JSON.stringify(args),
        ]);
        const exit = once(runner, "exit");
        await Promise.race([published, exit]);
        const leaf = Number(fs.readFileSync(ready, "utf8"));
        assert.ok(Number.isInteger(leaf) && leaf > 1);
        const parent = stat(leaf)?.parent;
        assert.ok(parent !== undefined);
        if (gitChild)
          assert.match(
            fs.readFileSync("/proc/" + String(parent) + "/cmdline", "utf8"),
            /\0status\0/u,
          );
        const leader = gitChild ? stat(parent)?.parent : parent;
        assert.ok(leader !== undefined);
        assert.equal(stat(leader)?.parent, runner.pid);
        const groups = [leaf, parent, leader].map((pid) => stat(pid)?.group);
        if (signal) runner.kill(signal);
        assert.deepEqual(await exit, signal ? [null, signal] : [0, null]);
        const pids = [leaf, parent, leader];
        const end = performance.now() + 1000;
        while (pids.some(stat) && performance.now() < end) await setImmediate();
        assert.deepEqual(pids.filter(stat), []);
        assert.deepEqual(groups, [leader, leader, leader]);
      },
    );

void test("deadline expires while installing handlers before spawn", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const launch = t.mock.method(childProcess, "spawn");
  const install = process.once.bind(process);
  t.mock.method(process, "once", (event: string, fn: () => void) => {
    now = 100;
    return install(event, fn);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await superviseProcess(shellProgram(), ["-c", "exit 0"], 100), undefined);
    assert.equal(launch.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

// Deliver exit before the last stream event without depending on kernel pipe sizes.
function observerFixture(t: TestContext, onSpawn?: () => void) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref: () => {},
  });
  const end = t.mock.method(child.stdin, "end", () => child.stdin);
  const kill = t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  t.mock.method(childProcess, "spawn", () => {
    onSpawn?.();
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { child, end, kill };
}

void test("deadline expires in spawn before stdin or timer", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { end, kill } = observerFixture(t, () => {
    now = 100;
  });
  const result = superviseProcess(shellProgram(), [], 100, false, { input: Buffer.from("x") });
  const stopped = kill.mock.callCount();
  assert.equal(await result, undefined);
  assert.equal(stopped, 1);
  assert.equal(end.mock.callCount(), 0);
});

for (const channel of ["stdin", "stderr"] as const)
  void test("zero exit before late " + channel + " failure keeps", async (t) => {
    const { child } = observerFixture(t);
    const result = superviseProcess(
      shellProgram(),
      [],
      2000,
      false,
      channel === "stdin" ? { input: Buffer.from("x") } : { rejectStderr: true },
    );
    child.stdout.emit("end");
    child.emit("exit", 0);
    if (channel === "stdin") child.stdin.emit("error", new Error("EPIPE"));
    else child.stderr.emit("data", Buffer.from("x"));
    assert.equal(await result, undefined);
  });

void test("zero exit with a live group member keeps even after stdout EOF", async () => {
  assert.equal(
    await superviseProcess(shellProgram(), ["-c", "sleep 5 >/dev/null & exit 0"]),
    undefined,
  );
});

void test("EPERM on exit-time group stop keeps even after zero exit and stdout EOF", async (t) => {
  const { child, kill } = observerFixture(t);
  kill.mock.mockImplementation(() => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  const result = superviseProcess(shellProgram(), [], 2000, false);
  child.stdout.emit("end");
  child.emit("exit", 0);
  assert.equal(await result, undefined);
  assert.equal(kill.mock.callCount(), 1);
});

void test(
  "stderr.destroy() at timeout lets parent exit while setsid grandchild holds stderr",
  { skip: process.platform !== "linux", timeout: 10000 },
  async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "supervise-stderr-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ready = join(dir, "ready");
    const args = [
      "-c",
      'setsid sh -c \'echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 15\' setsid "$1" >/dev/null & wait',
      "test",
      ready,
    ];
    const source = `
      const { superviseProcess } = await import(new URL("./supervise-process.ts", process.argv[1]));
      const { shellProgram } = await import(new URL("./git-program.ts", process.argv[1]));
      const result = await superviseProcess(
        shellProgram(),
        JSON.parse(process.argv[2]),
        300,
        false,
        { rejectStderr: true },
      );
      if (result !== undefined) process.exitCode = 1;
    `;
    const watcher = fs.watch(dir);
    t.after(() => watcher.close());
    const published = new Promise<void>((resolve) => {
      watcher.on("change", (_event, name) => {
        if (name === "ready") resolve();
      });
    });
    const runner = spawn(process.execPath, ["-e", source, import.meta.url, JSON.stringify(args)]);
    let grandchild: number | undefined;
    t.after(() => {
      if (grandchild !== undefined) {
        try {
          process.kill(grandchild, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
    });
    const exit = once(runner, "exit", { signal: AbortSignal.timeout(2000) });
    await Promise.race([published, exit]);
    grandchild = Number(fs.readFileSync(ready, "utf8").trim());
    assert.ok(Number.isInteger(grandchild) && grandchild > 1);
    assert.deepEqual(await exit, [0, null]);
    assert.ok(stat(grandchild) !== undefined);
  },
);

void test("EPERM logs one error and still stops the next group", (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const attempts: number[] = [];
  t.mock.method(process, "kill", (pid: number) => {
    attempts.push(pid);
    if (attempts.length === 1) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return true;
  });
  const cleanup = protectTransports();
  const a = launchObserver(shellProgram(), ["-c", "exit 0"], "pipe");
  const b = launchObserver(shellProgram(), ["-c", "exit 0"], "pipe");
  try {
    const handler = process.listeners("exit").at(-1);
    assert.ok(handler);
    handler(0);
    assert.deepEqual(attempts, [-Number(a.child.pid), -Number(b.child.pid)]);
    assert.equal(errors.mock.callCount(), 1);
  } finally {
    a.stop();
    b.stop();
    a.child.stdout?.destroy();
    b.child.stdout?.destroy();
    a.child.unref();
    b.child.unref();
    cleanup();
  }
});

void test("overlapping signal protections release each registration once", () => {
  const before = process.listenerCount("SIGTERM");
  const first = protectTransports();
  const second = protectTransports();
  try {
    first();
    assert.equal(process.listenerCount("SIGTERM"), before + 1);
    first();
    assert.equal(process.listenerCount("SIGTERM"), before + 1);
  } finally {
    second();
  }
  assert.equal(process.listenerCount("SIGTERM"), before);
  second();
  const third = protectTransports();
  try {
    assert.equal(process.listenerCount("SIGTERM"), before + 1);
  } finally {
    third();
  }
  assert.equal(process.listenerCount("SIGTERM"), before);
});
