import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { childProcess } from "../test/worktree-process.ts";

// While a fixture runs, every root process scan on the host blocks or times
// out, so these tests run only on request, alone:
//   sudo -n env SWARMREADY_TEST_STALLED_FUSE=1 node --test src/worktree/stalled.process.test.ts
// SWARMREADY_TEST_WORKTREE_CLI selects dist/cli.js or a native binary.
// For native builds set SWARMREADY_TEST_PROCESS_PROBE to compiled native-probe.ts.
//
// The server consumes requests without answering. Once FUSE has handed a
// request to userspace, even SIGKILL may leave the reader blocked until the
// server exits.
const fixture = String.raw`
import os, select, subprocess, sys
from pathlib import Path
shape, *cli = sys.argv[1:]
base = Path.cwd()
remote = base / "first/cache" if shape == "nested" else base / "remote"
view = base / "view"
def serve():
    import ctypes, struct
    libc = ctypes.CDLL(None, use_errno=True)
    def mount(source, path, kind, opts):
        if libc.mount(os.fsencode(source), os.fsencode(path), kind, 6, opts):
            raise OSError(ctypes.get_errno(), "mount")
    def fuse(path, source):
        fd = os.open("/dev/fuse", os.O_RDWR)
        mount(source, path, b"fuse", ("fd=%d,rootmode=40000,user_id=0,group_id=0" % fd).encode())
        return fd
    fd = fuse(remote, "/backing" if shape == "path source" else "remote")
    if shape in ("bindfs", "foreign bindfs"):
        other = fuse(view, remote / "proj")
    def reply(unique, error, payload=b""):
        os.write(fd, struct.pack("<IiQ", 16 + len(payload), error, unique) + payload)
    def attr():
        a = struct.pack("<QQQQQQIIIIIIIIII", 1, 0, 0, 0, 0, 0, 0, 0, 0, 0o40755, 2, 0, 0, 0, 4096, 0)
        return struct.pack("<QII", 0, 0, 0) + a
    import threading
    frozen = threading.Event()
    def requests():
        while True:
            data = os.read(fd, 1 << 18)
            _, opcode, unique = struct.unpack_from("<IIQ", data)
            if frozen.is_set():
                print("blocked", opcode, flush=True)
                continue
            if opcode == 26:
                reply(unique, 0, struct.pack("<IIIIHHIIHHII", 7, 31, 0, 0, 16, 12, 4096, 1, 0, 0, 0, 0) + bytes(24))
            elif opcode == 34: reply(unique, 0)
            elif opcode == 3: reply(unique, 0, attr())
            elif opcode == 1:
                reply(unique, 0, struct.pack("<QQQQII", 2, 0, 0, 0, 0, 0) + attr()[16:])
            elif opcode == 17:
                reply(unique, 0, struct.pack("<QQQQQIIII", 1000, 500, 500, 100, 50, 4096, 255, 4096, 0) + bytes(24))
            else: reply(unique, -38)
    threading.Thread(target=requests, daemon=True).start()
    os.stat(remote)
    if shape == "overlay":
        (base / "upper").mkdir()
        (base / "work").mkdir()
        mount("overlay", view, b"overlay", os.fsencode("lowerdir=" + str(remote / "proj") + ",upperdir=" + str(base / "upper") + ",workdir=" + str(base / "work")))
    if shape in ("no allow_other", "path source", "TMPDIR"):
        os.chdir(remote)
    frozen.set()
    print("ready", flush=True)
    sys.stdin.read()

if os.environ.get("SERVER"):
    serve()
    os._exit(0)


def git(*args):
    subprocess.run(["git", *args], check=True, stdout=subprocess.DEVNULL)
git("init", "-q", "-b", "main", "repo")
git("-C", "repo", "-c", "user.name=T", "-c", "user.email=test@localhost", "commit", "-qm", "init", "--allow-empty")
for name in ("first", "second"):
    git("-C", "repo", "worktree", "add", "-q", "--detach", str(base / name))

for path in (remote, view):
    path.mkdir()
if shape == "nested": (base / "repo/.git/info/exclude").write_text("cache/\n")
cmd = [sys.executable, "-I", __file__, *sys.argv[1:]]
if shape == "foreign bindfs":
    cmd = ["unshare", "-m", "--propagation", "private", *cmd]
server = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=dict(os.environ, SERVER="1"))
try:
    assert select.select([server.stdout], [], [], 5)[0] and server.stdout.readline() == b"ready\n"
    if shape == "alternates": (base / "repo/.git/objects/info/alternates").write_text(str(remote / "objects") + "\n")
    if shape == "include":
        with open(base / "repo/.git/config", "a") as config: config.write("\n[include]\n path = " + str(remote / "extra") + "\n")
    if shape == "TMPDIR": os.environ["TMPDIR"] = str(remote)
    held, inherited = os.pipe()
    child = subprocess.Popen([*cli, "worktree", "inventory", "--default-branch", "main",
        "--ownership", "none", "--min-idle-hours", "0"], cwd="repo", stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        pass_fds=(inherited,))
    os.close(inherited)
    out, err = child.communicate(timeout=15)
    if shape == "nested":
        assert child.returncode == 0 and not err, (out, err)
        assert select.select([held], [], [], 1)[0] and os.read(held, 1) == b""
        sys.stdout.buffer.write(out)
        sys.exit(0)
    if shape in ("alternates", "include"):
        if shape == "include": assert child.returncode != 0 and b"Keep" in err, (out, err)
        else: assert child.returncode == 0 and err == b"", (out, err)
        assert select.select([held], [], [], 1)[0] and os.read(held, 1) == b""
        assert select.select([server.stdout], [], [], 0)[0] and server.stdout.readline().startswith(b"blocked")
        sys.stdout.buffer.write(out + err)
        sys.exit(0)
    assert err == b"", err
    assert child.returncode == 0
    # The blocked helper must not hold a descriptor that the CLI inherited.
    assert select.select([held], [], [], 1)[0] and os.read(held, 1) == b""
    if len(cli) == 1:
        # Native identity fails closed before scanning. Check the same
        # supervisor separately with a pipe the blocked child must release.
        for name in ("first", "second"):
            assert ("keep " + name + " unreadable-git-identity").encode() in out, out
        held, inherited = os.pipe()
        child = subprocess.Popen([os.environ["SWARMREADY_TEST_PROCESS_PROBE"], "scan", str(base / "first")],
            cwd="repo", stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(inherited,))
        os.close(inherited)
        scan, err = child.communicate(timeout=15)
        assert err == b"", err
        assert child.returncode == 0
        assert select.select([held], [], [], 1)[0] and os.read(held, 1) == b""
        out += scan
    assert select.select([server.stdout], [], [], 0)[0] and server.stdout.readline().startswith(b"blocked")
    sys.stdout.buffer.write(out)
finally:
    server.kill()
    server.wait()
    if "child" in globals() and child.poll() is None:
        child.kill()
        child.wait()
`;
for (const shape of [
  "nested",
  "alternates",
  "include",
  "TMPDIR",
  "no allow_other",
  "path source",
  "bindfs",
  "overlay",
  "foreign bindfs",
])
  void test(
    "WL-stalled-fuse WL-checkout-process stalled FUSE " + shape,
    {
      skip:
        process.platform !== "linux" ||
        process.getuid?.() !== 0 ||
        process.env.SWARMREADY_TEST_STALLED_FUSE !== "1",
    },
    (t) => {
      const cli = process.env.SWARMREADY_TEST_WORKTREE_CLI;
      const command =
        cli === undefined
          ? [process.execPath, join(import.meta.dirname, "../cli.ts")]
          : cli.endsWith(".js")
            ? [process.execPath, cli]
            : [cli];
      // capability: Real FUSE requests require /dev/fuse, Python and private mounts.
      if (
        !existsSync("/dev/fuse") ||
        childProcess.spawnSync("unshare", [
          "-m",
          "--propagation",
          "private",
          "python3",
          "-I",
          "-c",
          "import ctypes",
        ]).status !== 0
      ) {
        t.skip("Private FUSE fixture unavailable");
        return;
      }
      const cwd = mkdtempSync(join(tmpdir(), "stalled-"));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      writeFileSync(join(cwd, "fixture.py"), fixture);
      const result = childProcess.spawnSync(
        "unshare",
        ["-m", "--propagation", "private", "python3", "-I", "fixture.py", shape, ...command],
        {
          cwd,
          encoding: "utf8",
          timeout: 25000,
          env: {
            SWARMREADY_TEST_PROCESS_PROBE: process.env.SWARMREADY_TEST_PROCESS_PROBE,
            PATH: "/usr/bin:/bin",
            AGENT_EVIDENCE_ROOT_WITHIN: cwd,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      if (shape === "nested") {
        assert.ok(
          result.stdout.includes(
            command.length === 1 ? "keep first unreadable-git-identity" : "keep first nested-mount",
          ),
          result.stdout,
        );
        return;
      }
      if (shape === "alternates") {
        for (const name of ["first", "second"])
          assert.ok(
            result.stdout.includes(
              "keep " +
                name +
                (command.length === 1 ? " unreadable-git-identity" : " unverified-policy"),
            ),
            result.stdout,
          );
        return;
      }
      if (shape === "include") {
        assert.match(result.stdout, /WORKTREE_DISCOVERY.*Keep/u);
        return;
      }
      assert.match(
        result.stdout,
        /Process scan exceeded \d+ ms \(elapsed=\d+ms, procs=\d+, targets=\d+\)/u,
      );
      for (const name of ["first", "second"])
        assert.ok(
          result.stdout.includes(
            "keep " +
              name +
              (command.length === 1 ? " unreadable-git-identity" : " unknown-checkout-process"),
          ),
          result.stdout,
        );
    },
  );
