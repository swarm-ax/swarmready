import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { linuxPaths } from "./linux-process.ts";
import { lexical, mountMatcher, parseMounts } from "./mounts.ts";

const label = "WL-mount-reexposure-fixtures ";
type Lines = string[] | { base_indices: number[]; append: string[] };
interface Row {
  id: string;
  expected: "Keep" | "Pass";
  checkout: string;
  checkout_lexical?: string;
  lines?: Lines;
  inspector?: Lines;
  foreign_table?: string[];
  tables?: Record<string, string[]>;
  procs?: { cwd: string }[];
  fs?: {
    symlinks: Record<string, string>;
    missing?: string[];
    eacces?: string[];
    nondir?: string[];
  } | null;
}
const source = readFileSync(
  new URL("../../../../docs/worktree-lifecycle-mount-fixtures.md", import.meta.url),
  "utf8",
);
const matrix = JSON.parse(source.split("```json")[1]?.split("```")[0] ?? "") as {
  process_fixtures: {
    id: string;
    fd: string;
    magic_link_device: string;
    magic_link_mount_id: number;
    mountinfo: string[] | "unreadable";
    expected: string;
  }[];
  base: string[];
  fixtures: Row[];
  foreign_fixtures: Row[];
};
function expand(lines: Lines) {
  return (
    Array.isArray(lines)
      ? lines
      : [...lines.base_indices.map((i) => matrix.base[i]), ...lines.append]
  ).join("\n");
}
function replay(row: Row) {
  const own = row.lines ?? row.inspector;
  assert.ok(own);
  const foreign = row.foreign_table ? [row.foreign_table] : Object.values(row.tables ?? {});
  const inputs = [expand(own), ...foreign.map(expand)];
  let tables;
  try {
    tables = inputs.map((raw) => parseMounts(raw));
  } catch (error) {
    assert.match(String(error), /Invalid mountinfo entry|Missing mountinfo/u);
    return "Keep";
  }
  const canonical = (raw: string) => {
    let path = raw;
    for (const [link, to] of Object.entries(row.fs?.symlinks ?? {}))
      if (path === link || path.startsWith(link + "/")) path = to + path.slice(link.length);
    if (row.fs?.missing?.some((p) => path === p || path.startsWith(p + "/")) === true) return null;
    return lexical(path);
  };
  const target = canonical(row.checkout_lexical ?? row.checkout);
  assert.equal(target, row.checkout);
  const ancestors = new Set<string>();
  for (const { cwd } of row.procs ?? []) {
    let p = cwd;
    while (p) {
      ancestors.add(p);
      p = p.slice(0, p.lastIndexOf("/"));
    }
    ancestors.add("/");
  }
  const match = mountMatcher(tables, ancestors, canonical, {
    directory(path) {
      if (row.fs?.eacces?.some((p) => path.startsWith(p + "/")) === true) return null;
      return row.fs?.nondir?.includes(path) !== true;
    },
  })(row.checkout);
  return match.active || match.uncertain !== undefined || (!row.procs && match.exposed)
    ? "Keep"
    : "Pass";
}
for (const row of [...matrix.fixtures, ...matrix.foreign_fixtures]) {
  void test(label + row.id, () => assert.equal(replay(row), row.expected));
  if (row.id === "Y68")
    void test(label + "Y68 reversed", () =>
      assert.equal(
        replay({ ...row, foreign_table: [...(row.foreign_table ?? [])].reverse() }),
        "Keep",
      ),
    );
}
const root = "1 0 8:1 / / rw - ext4 disk rw\n";
void test(label + "F5 covered identical root on a separate disk", () => {
  const table = parseMounts(
    root + "2 1 8:2 /repo /work rw - ext4 data rw\n3 2 8:2 /repo /work rw - ext4 data rw",
  );
  assert.equal(mountMatcher([table], new Set())("/work/wt").exposed, true);
});
for (const [a, b, keep] of [
  ["/a/", "/a/b/", true],
  ["/a/b", "/a///", true],
  ["/a", "/aa", false],
  ["/", "/b", true],
] as const)
  void test(label + "IPv6 " + a + " vs " + b, () => {
    const table = parseMounts(
      root +
        "2 1 0:1 / /work rw - nfs [::1]:" +
        a +
        " rw\n3 1 0:2 / /other rw - nfs4 [::1]:" +
        b +
        " rw",
    );
    assert.equal(
      mountMatcher([table], new Set())("/work/wt").uncertain,
      keep ? "/other" : undefined,
    );
  });
for (const kind of ["nfs", "smb"] as const)
  for (const path of ["/work", "/work/wt/sub", "/work/wt2", null, "bad"])
    void test(label + kind + " local export " + String(path), () => {
      const match = mountMatcher([parseMounts(root)], new Set(), lexical, {
        readTable(table) {
          if (table !== kind) return "";
          if (path === null) throw new Error("unavailable");
          return kind === "nfs" ? path + " *(rw)\n" : "[share]\n path = " + path + "\n";
        },
      })("/work/wt");
      assert.equal(match.exposed, path !== "/work/wt2");
      assert.equal(match.uncertain !== undefined, path !== "/work/wt2");
    });

for (const row of matrix.process_fixtures)
  void test(label + row.id, () => {
    const self = String(process.pid);
    const pid = self === "4242" ? "4243" : "4242";
    const dir = "/proc/" + pid + "/task/" + pid;
    const magic = dir + "/fd/3";
    let reads = 0;
    const view = linuxPaths({
      list(path) {
        if (path === "/proc") return ["1", self, pid];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        return path === dir + "/fd" ? ["3"] : [];
      },
      read(path) {
        if (path === "/proc/self/mountinfo") return root + "52 1 0:25 / /proc rw - proc proc rw";
        if (path.endsWith("/mountinfo")) {
          if (row.mountinfo === "unreadable") throw new Error("unreadable");
          return row.mountinfo.join("\n");
        }
        if (path.endsWith("/status")) return "NSpid:\t" + self;
        if (path.endsWith("/stat")) return "1 (w) S " + "0 ".repeat(19) + "0";
        return "";
      },
      link(path) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path.endsWith("/ns/mnt")) return path.startsWith(dir) ? "mnt:[2]" : "mnt:[1]";
        if (path === magic) return row.fd;
        return "/";
      },
      stat(path) {
        if (path === magic)
          return { dev: BigInt(row.magic_link_device.split(":")[1] ?? ""), ino: 2n };
        if (path === row.fd || path === dir + "/root" + row.fd) {
          if (path === row.fd) reads++;
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        }
        return { dev: 1n, ino: 1n };
      },
      mount: (path) => (path === magic ? String(row.magic_link_mount_id) : "1"),
    });
    const result = view.match?.("/work/wt");
    assert.ok(result);
    assert.equal(reads, 2);
    assert.equal(
      view.partial === true || result.uncertain !== undefined ? "Keep" : "Pass",
      row.expected,
    );
  });

void test(label + "foreign path option with ambiguous coverage", () => {
  const foreign = parseMounts(
    "5 0 0:1 / / rw - tmpfs tmpfs rw\n6 5 0:2 / /srv rw - tmpfs tmpfs rw\n7 5 0:3 / /srv rw - tmpfs tmpfs rw\n8 5 0:4 / /view rw - fixturefs none rw,path=/srv/data",
  );
  assert.equal(mountMatcher([parseMounts(root), foreign], new Set())("/work/wt").exposed, true);
});

for (const [kind, text] of [
  ["smb", "[global]\ninclude = /other"],
  ["smb", "[global]\nconfig backend = registry"],
  ["smb", "[global]\nconfig backend ="],
  ["smb", "[global]\nusershare max shares = 100"],
  ["smb", "[global]\nusershare max shares = -1"],
  ["smb", "[share]\nread only = yes"],
  ["nfs", "/work/wt\\040dir *(rw)"],
  ["nfs", "/work/wt\\000dir *(rw)"],
  ["nfs", "/other " + "a".repeat(1024 * 1024)],
] as const)
  void test(label + kind + " export syntax " + text.slice(0, 36).replaceAll("\n", " "), () => {
    const match = mountMatcher([parseMounts(root)], new Set(), lexical, {
      readTable: (table) => (table === kind ? text : ""),
    })("/work/wt dir");
    assert.equal(match.exposed, true);
  });

void test(label + "smb file config backend and disabled usershares stay clear", () => {
  const match = mountMatcher([parseMounts(root)], new Set(), lexical, {
    readTable: (table) =>
      table === "smb"
        ? "[global]\nconfig backend = file\nusershare max shares = 0\nusershare allow guests = yes\n[other]\npath = /other\n"
        : "",
  })("/work/wt");
  assert.equal(match.exposed, false);
  assert.equal(match.uncertain, undefined);
});
