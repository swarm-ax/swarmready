import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { basename } from "node:path";

import {
  dirFlags,
  fdPath,
  parentRemovable,
  snapshot,
  unchanged,
  verifyMissingAdmin,
  type MissingAdminInput,
  type MissingAdminResult,
  type VerifiedTree,
} from "./missing-admin-verify.ts";

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error("Checkout changed during scoped removal");
}

function prepareRemoval(tree: VerifiedTree, target: string) {
  const { root, entries, parentFd, targetFd, clock, verifyDeadline, commitDeadline, euid } = tree;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const targetPath = fdPath(parentFd) + "/" + basename(target);
  function verifyDirectory(fd: number, rel: string, expected: BigIntStats) {
    const current = fstatSync(fd, { bigint: true });
    check(
      current.dev === root.dev &&
        current.ino === expected.ino &&
        readlinkSync(fdPath(fd)) === (rel ? target + "/" + rel : target),
    );
  }
  // Repeat the metadata pass before the first unlink, then recheck each
  // original leaf immediately before use. Never delete an unverified name.
  function visit(fd: number, prefix: string, dir: BigIntStats, remove: boolean): number {
    const deadline = remove ? commitDeadline : verifyDeadline;
    check(clock() < deadline);
    verifyDirectory(fd, prefix, dir);
    check(unchanged(dir, fstatSync(fd, { bigint: true })));
    let count = 0;
    for (const raw of readdirSync(fdPath(fd), { encoding: "buffer" })) {
      check(clock() < deadline);
      const name = decoder.decode(raw);
      const rel = prefix ? prefix + "/" + name : name;
      const path = fdPath(fd) + "/" + name;
      const expected = entries.get(rel);
      const st = lstatSync(path, { bigint: true });
      check(
        expected !== undefined &&
          st.dev === root.dev &&
          expected === snapshot(st) &&
          (!st.isFile() || st.nlink === 1n),
      );
      count++;
      if (st.isDirectory()) {
        const child = openSync(path, dirFlags);
        try {
          count += visit(child, rel, st, remove);
          if (remove) {
            check(clock() < deadline);
            verifyDirectory(child, rel, st);
            const current = lstatSync(path, { bigint: true });
            check(current.dev === root.dev && current.ino === st.ino);
            rmdirSync(path);
          }
        } finally {
          closeSync(child);
        }
      } else if (remove) {
        check(st.isFile() || st.isSymbolicLink());
        verifyDirectory(fd, prefix, dir);
        const current = lstatSync(path, { bigint: true });
        check(
          clock() < deadline &&
            current.dev === root.dev &&
            expected === snapshot(current) &&
            (!current.isFile() || current.nlink === 1n),
        );
        unlinkSync(path);
      }
    }
    return count;
  }
  check(parentRemovable(fstatSync(parentFd, { bigint: true }), euid));
  check(visit(targetFd, "", root, false) === entries.size);
  return () => {
    check(clock() < commitDeadline);
    check(visit(targetFd, "", root, true) === entries.size);
    check(clock() < commitDeadline);
    verifyDirectory(targetFd, "", root);
    const current = lstatSync(targetPath, { bigint: true });
    check(current.dev === root.dev && current.ino === root.ino);
    rmdirSync(targetPath);
    try {
      lstatSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    }
    throw new Error("Target absence could not be confirmed");
  };
}

// The caller retains remove-dispatched until this returns success.
export function removeMissingAdmin(input: MissingAdminInput): Promise<MissingAdminResult> {
  return verifyMissingAdmin(input, (tree) =>
    prepareRemoval(tree, input.sealed.payload.canonicalTarget),
  );
}
