import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import { canonicalPath, linuxPaths } from "./linux-process.ts";

const self = String(process.pid);
const pid = self === "4242" ? "4243" : "4242";
const uid = process.getuid?.() ?? 1000;
const other = uid + 1;
const target = "/work/owner/repos/topic";
const ancestor = "/work/owner/repos";
const procRoot = "/proc/" + pid;
const basicAcl = "user::rwx\ngroup::---\nother::---\n";
const extendedAcl = "user::rwx\nuser:1234:r-x\ngroup::---\nmask::r-x\nother::---\n";
const mountTable = "10 1 8:1 / / rw - ext4 disk rw\n52 10 0:25 / /proc rw - proc proc rw\n";
const alias = (root: string, point = "/alias", options = "") =>
  `61 10 8:1 ${root} ${point} rw${options} - ext4 disk rw\n`;

function errno(code: string): never {
  throw Object.assign(new Error(code), { code });
}

function fixture(t: TestContext) {
  const settings = {
    directory: ancestor,
    owner: uid,
    mode: 0o700,
    acl: basicAcl,
    aclError: "",
    mounts: "",
    name: "worker",
    mountId: "10",
    checkout: target,
  };
  t.mock.method(fs, "readFileSync", (file: string) => {
    if (file.endsWith("/mountinfo")) return mountTable + settings.mounts;
    if (file.startsWith("/proc/self/fdinfo/")) return "mnt_id:\t" + settings.mountId + "\n";
    if (file === "/proc/self/status") return "NSpid:\t" + self;
    if (file.endsWith("/status")) return `Name:\t${settings.name}\nUid:\t${other}\n`;
    if (file.endsWith("/stat")) return "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n";
    if (file.endsWith("/cmdline")) return "systemd\0--user\0";
    return "";
  });
  t.mock.method(fs, "readdirSync", (file: string) => {
    if (file === "/proc") return ["1", self, pid];
    if (file === "/proc/1/task") return ["1"];
    if (file === procRoot + "/task") return [pid];
    return [];
  });
  t.mock.method(fs, "readlinkSync", (file: string) => {
    if (file.endsWith("/ns/pid")) return "pid:[4026531836]";
    if (file.endsWith("/ns/mnt")) return "mnt:[1]";
    if (file.startsWith(procRoot + "/") && file.endsWith("/cwd")) return errno("EACCES");
    if (file.startsWith(procRoot + "/") && file.endsWith("/root")) return "/";
    if (file !== target && file === settings.checkout) return target;
    if (/^\/proc\/1\/task\/1\/(?:root|cwd|exe)$/u.test(file)) return "/";
    return errno("EINVAL");
  });
  t.mock.method(fs, "statSync", (file: string) => ({
    uid: file === settings.directory ? settings.owner : uid,
    mode: file === settings.directory ? settings.mode : 0o755,
    dev: 1n,
    ino: 1n,
  }));
  t.mock.method(fs, "openSync", () => 4242);
  t.mock.method(fs, "closeSync", () => undefined);
  t.mock.method(childProcess, "spawnSync", () => ({
    status: 0,
    stdout: Buffer.from(settings.acl),
    ...(settings.aclError === ""
      ? {}
      : { error: Object.assign(new Error(), { code: settings.aclError }) }),
  }));
  function check() {
    syncBuiltinESMExports();
    try {
      const view = linuxPaths();
      const match = view.match?.(canonicalPath(settings.checkout));
      assert.ok(match);
      return match;
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
  // Keep mocks isolated to the synchronous scan. Each fixture has one scan.
  return { settings, check };
}

function match(t: TestContext, overrides: Partial<ReturnType<typeof fixture>["settings"]>) {
  const f = fixture(t);
  Object.assign(f.settings, overrides);
  return f.check();
}

void test("WL-process-other-user-private-checkout accepts an owner-private canonical component", (t) => {
  for (const directory of ["/work/owner", ancestor, target])
    assert.equal(match(t, { directory }).uncertain, undefined, directory);
  assert.equal(match(t, { mounts: alias(target + "2") }).uncertain, undefined);
  const link = "/work/owner/links/topic";
  assert.equal(match(t, { checkout: link, directory: "/work/owner/links" }).uncertain, "worker");
  assert.equal(match(t, { checkout: link, directory: ancestor }).uncertain, undefined);
  for (const mode of [0o710, 0o701])
    assert.equal(match(t, { mode }).uncertain, "worker", mode.toString(8));
});

void test("WL-process-other-user-shared-checkout keeps despite a name on the allowlist", (t) => {
  for (const mode of [0o755, 0o710, 0o701, 0o750, 0o705])
    assert.equal(match(t, { mode }).uncertain, "worker", mode.toString(8));
  assert.equal(match(t, { mode: 0o700 }).uncertain, undefined);
  for (const name of ["ssh-agent", "systemd"])
    assert.equal(match(t, { mode: 0o755, name }).uncertain, name);
});

void test("WL-process-privacy-acl keeps on extended, non-POSIX or failed ACL checks", (t) => {
  assert.equal(match(t, {}).uncertain, undefined);
  assert.equal(match(t, { acl: extendedAcl }).uncertain, "worker");
  assert.equal(match(t, { acl: "owner@:rwx:allow\n" }).uncertain, "worker");
  assert.throws(() => match(t, { aclError: "ENOTSUP" }), { code: "ENOTSUP" });
});

void test("WL-process-privacy-bind-mount keeps when a private path is exposed through another mount", (t) => {
  for (const mounts of [
    alias(target),
    alias(ancestor),
    alias(target + "/sub"),
    alias(target, "/alias", " idmapped"),
  ]) {
    const verdict = match(t, { mounts });
    assert.ok(verdict.uncertain !== undefined || verdict.nested !== undefined, mounts);
  }
  assert.equal(match(t, { mounts: alias(target + "2") }).uncertain, undefined);
  assert.equal(
    match(t, {
      mountId: "62",
      mounts: alias("/", ancestor) + `62 61 8:1 /@home ${ancestor} rw - ext4 disk rw\n`,
    }).uncertain,
    "worker",
  );
});

void test("WL-process-privacy-owner rejects privacy based on a foreign-owned ancestor", (t) => {
  assert.equal(match(t, { owner: other }).uncertain, "worker");
});

void test("WL-process-privacy-revalidation keeps if a second process scan loses path privacy", (t) => {
  for (const change of [
    { mode: 0o755 },
    { owner: other },
    { acl: extendedAcl },
    { mounts: alias(target) },
  ]) {
    assert.equal(match(t, {}).uncertain, undefined);
    assert.equal(match(t, change).uncertain, "worker", JSON.stringify(change));
  }
});
