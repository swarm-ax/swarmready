import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  watch,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { adaptiveTestTimeout, childProcess } from "../test/worktree-process.ts";
import {
  shellProgram,
  runtimeProgram,
  gitProgram,
  requireProgram,
  withGitSelection,
  type GitProgram,
} from "./git-program.ts";
import * as runner from "./git.ts";

const program = shellProgram();
// Git sites run with the pass's own Git handle. Other sites take any program.
for (const [site, run] of Object.entries<(git: GitProgram) => unknown>({
  discovery: (git) => runner.discoverGit(git, "/", "/", "registrations"),
  commonDirectory: (git) => runner.discoverGit(git, "/", "/", "common-dir"),
  unconfirmed: () => runner.discoverGit(undefined, "/", "/", "registrations"),
  inspection: (git) => runner.inspectGit(git, "/", []),
  sparse: (git) => runner.inspectGitInput(git, "/", [], "a\0"),
  ignored: (git) => runner.inspectGit(git, "/", ["--ignored"]),
  transportConfig: (git) => runner.transportConfig(git, "/", []),
  remote: (git) => runner.inspectRemote(git, "/", [], 2000),
  forge: () => runner.inspectGithub(program, ["-c", "true"], 2000),
  ownership: () => runner.adapter(program, ["-c", "echo '{}'"], 2000),
  mounts: () => runner.outside("mounts", "/proc/self/mountinfo"),
  admin: () => runner.outside("identity", "/"),
  paths: () => runner.outsideBatch("paths", ["/"]),
  inodes: () => runner.outsideBatch("inodes", ["/"]),
  identity: () => runner.superviseNode(program, "", []),
  canonical: () => runner.outside("real", "/"),
  selection: () => runner.outside("program", "sh", "/bin"),
  record: () => runner.outside("record", "/missing"),
  storage: () => runner.outside("storage", "/missing"),
}))
  for (const elapsed of [2000, 2001])
    void test("WL-stalled-fuse " + site + " rejects at " + elapsed + " ms", async (t) => {
      // Select Git before the clock and spawn are stubbed.
      await withGitSelection(async () => {
        const git = requireProgram(gitProgram());
        const start = t.mock.method(childProcess, "spawn");
        syncBuiltinESMExports();
        t.after(() => {
          start.mock.restore();
          syncBuiltinESMExports();
        });
        let calls = 0;
        t.mock.method(performance, "now", () => (calls++ === 0 ? 0 : elapsed));
        await assert.rejects(async () => {
          await run(git);
        }, /deadline/u);
        assert.equal(start.mock.callCount(), 0);
      });
    });

for (const native of [true, false]) {
  for (const escaped of [true, false]) {
    void test(
      "WL-unknown-orchestration-owner " +
        (native ? "native" : "Node") +
        " adapter with " +
        (escaped ? "setsid" : "group") +
        " writer",
      { skip: process.platform !== "linux", timeout: adaptiveTestTimeout(10000) },
      async (t) => {
        const root = mkdtempSync(join(tmpdir(), "adapter-"));
        const ready = join(root, "ready");
        const release = join(root, "release");
        const done = join(root, "done");
        const watcher = watch(root);
        const finished = new Promise<void>((resolve) =>
          watcher.on("change", (_event, name) => {
            if (name === "done") resolve();
          }),
        );
        t.after(() => {
          watcher.close();
          rmSync(root, { recursive: true, force: true });
        });
        // The child publishes readiness before the leader exits. The parent
        // releases an escaped writer only after observing the runner result.
        const writer = `
        const fs=require("node:fs");
        const [root,ready,release,done]=process.argv.slice(1);
        const timer=setTimeout(()=>process.exit(1),8000);
        const watcher=fs.watch(root,()=>{
          if(!fs.existsSync(release))return;
          watcher.close();
          try{fs.writeSync(1,"late");}catch{}
          fs.writeFileSync(done,"");
          clearTimeout(timer);
        });
        fs.writeFileSync(ready,String(process.pid));
        process.send("ready");
        process.disconnect();
      `;
        const leader = `
        const child=require("node:child_process").spawn(process.execPath,["-e",process.argv[1],...process.argv.slice(2)],{detached:${String(escaped)},stdio:["ignore","inherit","ignore","ipc"]});
        child.once("message",()=>{process.stdout.write('{"ok":true}');child.unref();});
      `;
        const signals = t.mock.method(process, "kill");
        const result = runner.adapter(
          runtimeProgram(),
          ["-e", leader, writer, root, ready, release, done],
          1500,
          native,
        );
        try {
          if (native && escaped) assert.deepEqual(await result, { ok: true });
          else await assert.rejects(result, /failed/u);
          if (native) {
            const sent = signals.mock.calls.map((call) => call.arguments[1]);
            assert.deepEqual(sent, escaped ? [0] : [0, "SIGKILL"]);
          }
          assert.ok(existsSync(ready));
          const pid = Number(readFileSync(ready, "utf8"));
          assert.ok(pid > 1);
          if (escaped) assert.ok(existsSync("/proc/" + pid));
        } finally {
          if (escaped) {
            writeFileSync(release, "");
            await finished;
          }
        }
      },
    );
  }
  void test(
    "WL-unknown-orchestration-owner one JSON document native=" + String(native),
    { skip: native && process.platform !== "linux" },
    async () => {
      assert.deepEqual(await runner.adapter(program, ["-c", "echo '{}'"], 2000, native), {});
      for (const data of ["{", "{}{}", "{} extra"])
        await assert.rejects(
          runner.adapter(program, ["-c", 'printf %s "$1"', "test", data], 2000, native),
          SyntaxError,
        );
    },
  );
}

void test("WL-stalled-fuse unexpected PATH error stops Git selection", async (t) => {
  const path = "/" + "a".repeat(4096) + ":/usr/bin";
  await assert.rejects(runner.outside("program", "git", path));
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  process.env.PATH = path;
  await assert.rejects(
    withGitSelection(() => undefined),
    /Git selection failed/u,
  );
});

void test("WL-unknown-orchestration-owner rejects a document parsed at the deadline", async (t) => {
  const parse = JSON.parse;
  let expired = false;
  t.mock.method(performance, "now", () => (expired ? 2000 : 0));
  t.mock.method(JSON, "parse", (data: string) => {
    if (data === "{}") expired = true;
    return parse(data) as unknown;
  });
  await assert.rejects(
    runner.adapter(program, ["-c", "printf '{}'"], 2000),
    /Ownership inspection exceeded/u,
  );
});

void test("WL-stalled-fuse shell treats -foo as a directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cwd-"));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "-foo"));
  process.chdir(root);
  const version = await withGitSelection(() =>
    runner.inspectGit(requireProgram(gitProgram()), "-foo", ["--version"]),
  );
  assert.match(version.toString(), /^git version/u);
});
