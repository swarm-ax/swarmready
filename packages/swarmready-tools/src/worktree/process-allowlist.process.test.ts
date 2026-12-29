import assert from "node:assert/strict";
import { test } from "node:test";

import { processFixture } from "../test/process-retire.ts";
import { linuxPaths } from "./observation.ts";

function unreadable(name: string, cmdline = "systemd\0--user\0") {
  const pid = process.pid === 2149 ? "2148" : "2149";
  const base = "/proc/" + pid;
  function fail(code: string): never {
    throw Object.assign(new Error(code), { code });
  }
  return linuxPaths({
    read(path) {
      if (path.endsWith("/status"))
        return (
          "Name:\t" + name + "\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + process.pid
        );
      if (path.endsWith("/cmdline"))
        return cmdline === "ENOENT" || cmdline === "EACCES" ? fail(cmdline) : cmdline;
      if (path.endsWith("/stat")) return "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n";
      if (path.endsWith("/maps")) return path.startsWith(base) ? fail("EACCES") : "";
      if (path.endsWith("/mountinfo"))
        return "10 1 8:1 / / rw - ext4 /dev/root rw\n52 10 0:25 / /proc rw - proc proc rw\n";
      return fail("ENOENT");
    },
    list(path) {
      if (path === "/proc") return ["1", String(process.pid), pid];
      if (path === "/proc/1/task") return ["1"];
      if (path === base + "/task") return [pid];
      if (path.endsWith("/fd")) return [];
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      return "/";
    },
    stat: () => ({ dev: 1n, ino: 1n }),
    privatePath: () => true,
  });
}
const linux = { skip: process.platform !== "linux" };
void test(
  "WL-process-allowlisted-unreadable defaults and absent sockets warn once",
  linux,
  async (t) => {
    const { preview } = processFixture(t);
    for (const name of ["ssh-agent", "gpg-agent", "sshd-session", "systemd", "(sd-pam)"]) {
      const { row, warnings } = await preview(() => unreadable(name));
      assert.equal(row.verdict, "retire", JSON.stringify(row));
      assert.deepEqual(
        warnings.map((w) => w.message),
        ["container mounts not inspected"],
      );
    }
  },
);
void test(
  "WL-process-allowlisted-unreadable systemd requires a readable --user argument",
  linux,
  async (t) => {
    const { preview } = processFixture(t);
    for (const cmdline of ["systemd\0--system\0", "ENOENT", "EACCES"]) {
      const { row } = await preview(() => unreadable("systemd", cmdline));
      assert.equal(row.reason, "unknown-checkout-process", JSON.stringify(row));
    }
  },
);
void test(
  "WL-process-allowlisted-unreadable only explicit user options replace defaults and match truncated comm exactly",
  linux,
  async (t) => {
    const { preview, untrusted } = processFixture(t);
    const check = async (name: string, allow?: string) =>
      (
        await preview(
          () => unreadable(name),
          allow === undefined ? [] : ["--process-allowlist", allow],
        )
      ).row;
    assert.equal((await check("custom", "custom")).verdict, "retire");
    assert.match((await check("custom")).next, /custom/u);
    assert.equal(
      (await preview(() => unreadable("custom"), ["--user-config", untrusted])).row.verdict,
      "keep",
    );
    assert.match((await check("ssh-agent", "custom")).next, /ssh-agent/u);
    const long = "very-long-daemon-name",
      comm = long.slice(0, 15);
    assert.equal((await check(comm, comm)).verdict, "retire");
    assert.equal((await check(comm, long)).verdict, "keep");
  },
);
void test(
  "WL-process-allowlisted-unreadable a new unreadable process keeps the checkout at revalidation",
  linux,
  async (t) => {
    const { preview, target } = processFixture(t);
    let scans = 0;
    const { row } = await preview(
      () => unreadable(++scans === 1 ? "ssh-agent" : "worker"),
      ["--apply", "--path", target],
    );
    assert.ok(scans >= 2, JSON.stringify(row));
    assert.equal(row.verdict, "keep");
    assert.match(row.next, /worker/u);
  },
);
