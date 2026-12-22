import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { suite } from "node:test";

import { rejection } from "../test/missing-admin-fixture.ts";
import { fixtureConcurrency } from "../test/worktree-process.ts";

void suite(
  "missing Git admin admission and revalidation",
  { concurrency: fixtureConcurrency },
  () => {
    rejection("P2-13 lost lock", (f) => f.loseLock());
    rejection("P2-13 lost final lock", (f) => {
      f.fault.lateLock = true;
    });
    for (const key of [
      "missing",
      "corrupt",
      "symlink",
      "attemptId",
      "headOid",
      "checksAttested",
      "admissionHoldId",
    ])
      rejection("P2-14 " + key, (f) => {
        const path = f.recovery();
        if (key === "missing") unlinkSync(path);
        else if (key === "corrupt") writeFileSync(path, "{");
        else if (key === "symlink") {
          renameSync(path, path + ".old");
          symlinkSync(path + ".old", path);
        } else {
          const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
          record[key] =
            key === "headOid" ? "0".repeat(40) : key === "attemptId" ? "changed" : undefined;
          writeFileSync(path, JSON.stringify(record));
        }
      });
    rejection("P2-15 pruned", () => {}, "pruned");
    rejection(
      "P2-16 materialized",
      (f) => {
        mkdirSync(f.file("dir"));
        writeFileSync(f.file("dir/file"), "hello");
      },
      "sparse",
    );
    rejection("P2-17 ignored size", (f) => writeFileSync(f.file("file.tmp"), "changed"));
    rejection("P2-17 ignored mtime", (f) => utimesSync(f.file("file.tmp"), 1, 1));
    rejection("P2-17 ignored policy", (f) => f.parsed.options.ignored?.disposable?.push(".env"));
    rejection("P2-18 reopened", (f) =>
      Object.assign(f.observation.pulls[0] ?? {}, { state: "open" }),
    );
    rejection(
      "P2-18 remote tip deleted",
      (f) => f.git(f.remote, "update-ref", "-d", "refs/heads/main"),
      "detached",
    );
    rejection("P2-18 protected", (f) => f.parsed.options.refs.push("refs/heads/topic"));
    rejection(
      "P2-18 disabled",
      (f) =>
        writeFileSync(
          f.userConfigPath,
          JSON.stringify({ retire: "advise", autoRetireEnabled: false }),
        ),
      "auto",
    );
    rejection(
      "P2-18 label",
      (f) => {
        Object.assign(f.observation.pulls[0] ?? {}, { labels: ["hold"] });
        writeFileSync(
          f.userConfigPath,
          JSON.stringify({ retire: "auto", autoRetireEnabled: true, optOutLabels: ["hold"] }),
        );
      },
      "auto",
    );
    rejection("P2-19 owner", (f) => f.claims(true), "owner");
    rejection("P2-19 recent", (f) => {
      const date = new Date(Date.now() + 60000);
      utimesSync(f.file("exec"), date, date);
    });
    rejection("P2-19 nested", (f) => mkdirSync(f.file("dir/.git")));
    rejection("P2-19 revoked", (f) => f.revoke());
    rejection("P2-20 process", (f) => {
      f.fault.process = true;
    });
    rejection("P2-20 container", (f) => {
      f.fault.container = true;
    });
    for (const path of ["dir", "/proc/self/fd"])
      rejection("P2-20 mount " + path, (f) => {
        f.fault.mount =
          "999999 1 8:1 / " +
          (path === "dir" ? f.file(path) : path) +
          " rw - ext4 /dev/fixture rw\n";
      });
    rejection("P2-21 swapped", (f) => {
      renameSync(f.target, f.target + ".old");
      cpSync(f.target + ".old", f.target, { recursive: true, verbatimSymlinks: true });
    });
  },
);
