import assert from "node:assert/strict";
import fs, {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { execFileSync, missingAdminGitTemplate, restoreGitTemplate } from "./worktree-process.ts";
import * as worktreeProcess from "./worktree-process.ts";

void test("adaptive test deadlines grow only under corroborated CPU pressure", (t) => {
  let pressure: string | undefined = "some avg10=0.00 avg60=75.00 avg300=50.00 total=1000";
  let load = 8;
  t.mock.method(os, "availableParallelism", () => 4);
  t.mock.method(os, "loadavg", () => [load, 8, 8]);
  t.mock.method(fs, "readFileSync", (file: string) => {
    if (file === "/proc/pressure/cpu" && pressure !== undefined) return pressure;
    if (file === "/proc/self/cgroup") return "0::/";
    if (file === "/sys/fs/cgroup/cpu.max") return "200000 100000";
    throw new Error("Unavailable fixture input");
  });
  syncBuiltinESMExports();
  try {
    const timeout = worktreeProcess.adaptiveTestTimeout;
    assert.equal(typeof timeout, "function");
    assert.equal(timeout(1000), 1000);
    pressure = "some avg10=25.00 avg60=0.00 avg300=0.00 total=1000";
    load = 1;
    assert.equal(timeout(1000), 1000);
    load = 3;
    assert.equal(timeout(1000), 1500);
    pressure = "some avg10=95.00 avg60=0.00 avg300=0.00 total=1000";
    assert.equal(timeout(1000), 2000);
    pressure = "some avg10=invalid";
    assert.equal(timeout(1000), 1000);
    pressure = undefined;
    assert.equal(timeout(1000), 1000);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("restored Git templates isolate tracked files and Git metadata", (t) => {
  const root = mkdtempSync(join(tmpdir(), "git-template-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, "first");
  const second = join(root, "second");
  restoreGitTemplate(first, missingAdminGitTemplate);
  writeFileSync(join(first, "dir/file"), "changed");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  git(first, "branch", "first-only");

  restoreGitTemplate(second, missingAdminGitTemplate);

  assert.equal(readFileSync(join(second, "dir/file"), "utf8"), "hello");
  assert.equal(readlinkSync(join(second, "link")), "dir/file");
  assert.ok(lstatSync(join(second, "exec")).mode & 0o100);
  assert.equal(git(second, "branch", "--list", "first-only"), "");
  assert.equal(git(second, "status", "--porcelain"), "");
});
