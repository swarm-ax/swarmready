import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { execFileSync, missingAdminGitTemplate, restoreGitTemplate } from "./worktree-process.ts";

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
