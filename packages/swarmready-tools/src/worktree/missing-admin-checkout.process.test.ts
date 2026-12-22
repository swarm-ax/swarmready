import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { suite } from "node:test";

import { rejection } from "../test/missing-admin-fixture.ts";
import { execFileSync, fixtureConcurrency } from "../test/worktree-process.ts";

void suite("missing Git admin checkout changes", { concurrency: fixtureConcurrency }, () => {
  for (const name of ["new.tmp", "untracked"])
    rejection((name === "new.tmp" ? "P2-04 " : "P2-05 ") + name, (f) =>
      writeFileSync(f.file(name), "added"),
    );
  for (const name of ["empty", "empty.tmp"])
    rejection("P2-06 " + name, (f) => mkdirSync(f.file(name)));
  for (const text of ["HELLO", "longer"])
    rejection("P2-07 " + text, (f) => writeFileSync(f.file("dir/file"), text));
  rejection("P2-08 deleted", (f) => unlinkSync(f.file("dir/file")));
  rejection("P2-09 executable", (f) => chmodSync(f.file("dir/file"), 0o755));
  rejection("P2-09 regular", (f) => chmodSync(f.file("exec"), 0o644));
  for (const kind of ["symlink", "directory", "fifo"])
    rejection("P2-10 " + kind, (f) => {
      const path = f.file("dir/file");
      unlinkSync(path);
      if (kind === "symlink") symlinkSync(f.outside, path);
      else if (kind === "directory") mkdirSync(path);
      else execFileSync("mkfifo", [path]);
    });
  for (const kind of ["edit", "delete", "symlink"])
    rejection("P2-11 pointer " + kind, (f) => {
      const path = f.file(".git");
      if (kind === "edit") writeFileSync(path, "gitdir: elsewhere");
      else {
        unlinkSync(path);
        if (kind === "symlink") symlinkSync(f.outside, path);
      }
    });
});
