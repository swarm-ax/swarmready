import assert from "node:assert/strict";
import { test } from "node:test";

import { gate as checkoutProcessGate } from "./gates/checkout-process.ts";
import { linuxPaths } from "./linux-process.ts";
import { lexical, mountMatcher, parseMounts } from "./mounts.ts";

// Mount shapes from the #481 review. Every procfs link verifies, so the mount
// tables alone decide the verdict. Paths are synthetic; nothing touches disk.
const busy = "WL-checkout-process ";
const self = String(process.pid);
const pid = self === "4242" ? "4243" : "4242";
const base = "/proc/" + pid;
const reader = base + "/task/" + pid + "/root";
const rootMount = "10 1 8:1 / / rw - ext4 disk rw\n";
const procMount = "52 10 0:25 / /proc rw - proc proc rw\n";
const procStat = (start = "100") =>
  "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 " + start + " 0 0\n";
type Verdict = "used" | "uncertain" | "clear" | "incomplete";
interface Shape {
  own?: string;
  foreign?: string;
  cwd?: string;
  fds?: string[];
  target: string;
  mount?: string;
  mountError?: string;
  // Symlinks for layer resolution: "own:/path" or "ns:/path" maps to the link text.
  links?: Record<string, string>;
  missing?: string[];
  denied?: string[];
  initRoot?: bigint;
}
const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};
function fixture(s: Shape) {
  const calls: string[] = [];
  const fs = {
    read(path: string) {
      calls.push(path);
      if (path.endsWith("/status"))
        return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self;
      if (path.endsWith("/stat")) return procStat();
      if (path.endsWith("/maps")) return "";
      if (path.endsWith("/mountinfo"))
        return path.startsWith(base) && s.foreign !== undefined
          ? rootMount + s.foreign
          : rootMount + procMount + (s.own ?? "");
      return fail("ENOENT");
    },
    list(path: string) {
      calls.push(path);
      if (path === "/proc") return ["1", self, pid];
      if (path === "/proc/1/task") return ["1"];
      if (path === base + "/task") return [pid];
      if (path.endsWith("/fd"))
        return path.startsWith(base) ? (s.fds ?? []).map((_, i) => String(i)) : [];
      return fail("ENOENT");
    },
    link(path: string) {
      calls.push(path);
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt"))
        return path.startsWith(base) && s.foreign !== undefined ? "mnt:[2]" : "mnt:[1]";
      if (!path.startsWith(base)) return "/";
      if (path.endsWith("/cwd")) return s.cwd ?? "/";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/exe")) return "/usr/bin/example";
      if (path.includes("/fd/")) return s.fds?.[Number(path.split("/").at(-1))] ?? fail("ENOENT");
      return fail("ENOENT");
    },
    stat(path: string) {
      calls.push(path);
      return { dev: 1n, ino: path === "/proc/1/root" ? (s.initRoot ?? 1n) : 1n };
    },
    ...(s.mount === undefined && s.mountError === undefined
      ? {}
      : { mount: () => (s.mountError === undefined ? (s.mount ?? "") : fail(s.mountError)) }),
    ...(s.links === undefined
      ? {}
      : {
          symlink(path: string) {
            calls.push(path);
            const key = path.startsWith(reader) ? "ns:" + path.slice(reader.length) : "own:" + path;
            const inside = (prefix: string) => key === prefix || key.startsWith(prefix + "/");
            if (s.missing?.some(inside) === true) return fail("ENOENT");
            if (s.denied?.some(inside) === true) return fail("EACCES");
            return s.links?.[key];
          },
        }),
  };
  return { fs, calls };
}
function run(s: Shape) {
  const view = linuxPaths(fixture(s).fs);
  const match = view.match?.(s.target);
  assert.ok(match);
  return match;
}
function verdict(s: Shape): Verdict {
  const view = linuxPaths(fixture(s).fs);
  const match = view.match?.(s.target);
  if (match === undefined) return "incomplete";
  if (match.active) return "used";
  if (match.uncertain !== undefined) return "uncertain";
  return view.complete ? "clear" : "incomplete";
}
const ext4 = (id: string, parent: string, device: string, root: string, point: string) =>
  [id, parent, device, root, point, "rw - ext4 data rw\n"].join(" ");
const tmpfs = (id: string, parent: string, device: string, point: string) =>
  [id, parent, device, "/", point, "rw - tmpfs t rw\n"].join(" ");
const fuse = (point: string, source: string, options: string, type = "fuse") =>
  "90 10 0:95 / " + point + " rw,nosuid,nodev - " + type + " " + source + " rw," + options + "\n";

const shapes: [string, Shape, Verdict][] = [
  [
    "control subdirectory bind",
    { own: ext4("50", "10", "8:1", "/ck/wt/sub", "/app"), cwd: "/app", target: "/ck/wt" },
    "used",
  ],
  [
    "mount at a sibling prefix of the checkout path",
    {
      own: tmpfs("40", "10", "0:60", "/ck") + ext4("50", "10", "8:1", "/ck2/wt/sub", "/app"),
      cwd: "/app",
      target: "/ck2/wt",
    },
    "used",
  ],
  [
    "mount --move lists the top mount before the mount it covers",
    {
      own:
        ext4("30", "40", "8:2", "/", "/srv") +
        tmpfs("40", "10", "0:60", "/srv") +
        ext4("50", "10", "8:2", "/repo/wt/sub", "/app"),
      cwd: "/app",
      target: "/srv/repo/wt",
    },
    "used",
  ],
  [
    "MOVE_MOUNT_BENEATH alias in another namespace",
    {
      own: ext4("30", "40", "8:2", "/", "/srv") + tmpfs("40", "10", "0:60", "/srv"),
      foreign: ext4("90", "10", "8:2", "/repo/wt/sub", "/app"),
      cwd: "/app",
      target: "/srv/repo/wt",
    },
    "used",
  ],
  [
    "later mount over an ancestor hides the checkout mount",
    {
      own:
        tmpfs("80", "10", "0:90", "/h") +
        tmpfs("81", "80", "0:91", "/h/b") +
        tmpfs("82", "80", "0:92", "/h") +
        "83 10 0:92 /b/wt/sub /app rw - tmpfs c rw\n",
      cwd: "/app",
      target: "/h/b/wt",
    },
    "used",
  ],
  [
    "two mounts at one point without a kernel mount ID",
    {
      own:
        ext4("30", "10", "8:2", "/", "/srv") +
        tmpfs("40", "10", "0:60", "/srv") +
        ext4("50", "10", "8:2", "/repo/wt/sub", "/app"),
      cwd: "/app",
      target: "/srv/repo/wt",
    },
    "uncertain",
  ],
  [
    "kernel mount ID selects among mounts at one point",
    {
      own:
        ext4("30", "10", "8:2", "/", "/srv") +
        tmpfs("40", "10", "0:60", "/srv") +
        ext4("50", "10", "8:2", "/repo/wt/sub", "/app"),
      cwd: "/app",
      target: "/srv/repo/wt",
      mount: "30",
    },
    "used",
  ],
  [
    "kernel mount ID absent from the table",
    { own: ext4("50", "10", "8:1", "/ck/wt/sub", "/app"), target: "/ck/wt", mount: "99" },
    "uncertain",
  ],
  [
    "checkout mount ID unreadable",
    { own: ext4("50", "10", "8:1", "/ck/wt/sub", "/app"), target: "/ck/wt", mountError: "ENOENT" },
    "uncertain",
  ],
  [
    "nested mount inside the checkout used through an alias",
    {
      own: tmpfs("70", "10", "0:80", "/ck/wt/cache") + tmpfs("71", "10", "0:80", "/alias"),
      cwd: "/alias/x",
      target: "/ck/wt",
    },
    "uncertain",
  ],
  [
    "nested mount inside the checkout used from another namespace",
    {
      own: tmpfs("70", "10", "0:80", "/ck/wt/cache"),
      foreign: tmpfs("91", "10", "0:80", "/c"),
      cwd: "/c",
      target: "/ck/wt",
    },
    "uncertain",
  ],
  [
    "unreferenced nested mount inside the checkout",
    { own: tmpfs("70", "10", "0:80", "/ck/wt/cache"), target: "/ck/wt" },
    "uncertain",
  ],
  [
    "checkout on an overlay used through its upper directory",
    {
      own: "60 10 0:70 / /ow rw - overlay ov rw,lowerdir=/olow,upperdir=/oup/u,workdir=/oup/w\n",
      cwd: "/oup/u/wt/sub",
      target: "/ow/wt",
    },
    "used",
  ],
  [
    "checkout on an overlay with a descriptor only in a lower layer",
    {
      own: "60 10 0:70 / /ow rw - overlay ov rw,lowerdir=/olow,upperdir=/oup/u,workdir=/oup/w\n",
      fds: ["/olow/wt/sub/f"],
      target: "/ow/wt",
    },
    "clear",
  ],
  [
    "checkout on a read-only overlay",
    {
      own: "60 10 0:70 / /ow rw - overlay ov ro,lowerdir=/olow:/olow2\n",
      cwd: "/oup/u/wt",
      target: "/ow/wt",
    },
    "clear",
  ],
  [
    "checkout on an overlay with a relative upper directory",
    {
      own: "60 10 0:70 / /ow rw - overlay ov rw,lowerdir=/olow,upperdir=u,workdir=w\n",
      target: "/ow/wt",
    },
    "uncertain",
  ],
  [
    "upper directory on a mount without a path root",
    {
      own:
        "70 10 0:4 net:[1] /up rw - nsfs nsfs rw\n" +
        "60 10 0:70 / /ow rw - overlay ov rw,lowerdir=/olow,upperdir=/up/u,workdir=/w\n",
      target: "/ow/wt",
    },
    "uncertain",
  ],
  [
    "checkout on a bindfs view used through its source",
    {
      own: fuse("/view", "/srv/real", "user_id=1000,group_id=1000,allow_other"),
      cwd: "/srv/real/wt/sub",
      target: "/view/wt",
    },
    "used",
  ],
  [
    "bindfs view of a checkout ancestor",
    {
      own: fuse("/b", "/ck", "user_id=1000,group_id=1000,allow_other"),
      cwd: "/b/wt/sub",
      target: "/ck/wt",
    },
    "used",
  ],
  [
    "bindfs without allow_other still translates its source",
    { own: fuse("/b", "/ck", "user_id=1000,group_id=1000"), cwd: "/b/wt/sub", target: "/ck/wt" },
    "used",
  ],
  [
    "FUSE allow_other with a source that is not a path",
    {
      own: fuse("/mnt/s", "root@localhost:/", "user_id=0,group_id=0,allow_other", "fuse.sshfs"),
      cwd: "/mnt/s/ck/wt/sub",
      target: "/ck/wt",
    },
    "uncertain",
  ],
  [
    "FUSE allow_root with a source that is not a path",
    {
      own: fuse("/mnt/s", "remote:", "user_id=0,group_id=0,allow_root", "fuse.rclone"),
      cwd: "/mnt/s/x",
      target: "/ck/wt",
    },
    "uncertain",
  ],
  [
    "FUSE without allow_other and a source that is not a path",
    {
      own: fuse("/run/user/1000/doc", "portal", "user_id=1000,group_id=1000", "fuse.portal"),
      cwd: "/run/user/1000/doc/x",
      target: "/ck/wt",
    },
    "clear",
  ],
  [
    "unreferenced FUSE allow_other mount",
    {
      own: fuse("/mnt/s", "root@localhost:/", "user_id=0,group_id=0,allow_other", "fuse.sshfs"),
      target: "/ck/wt",
    },
    "clear",
  ],
  [
    "checkout on FUSE without a path source",
    {
      own: fuse("/mnt/s", "root@localhost:/", "user_id=1000,group_id=1000", "fuse.sshfs"),
      target: "/mnt/s/wt",
    },
    "uncertain",
  ],
  [
    "checkout on ecryptfs",
    {
      own: "93 10 0:97 / /srv/u rw - ecryptfs /srv/.ecryptfs/u/.Private rw,ecryptfs_sig=0\n",
      target: "/srv/u/wt",
    },
    "uncertain",
  ],
  [
    "aufs branches are not listed",
    { own: "94 10 0:98 / /union rw - aufs none rw,si=1\n", cwd: "/union/x", target: "/ck/wt" },
    "uncertain",
  ],
  [
    "overlay redirect_dir option is not a layer",
    {
      own: "62 10 0:51 / /app rw - overlay overlay rw,lowerdir=/base,upperdir=/u,workdir=/w,redirect_dir=nofollow\n",
      cwd: "/app/x",
      target: "/ck/wt",
    },
    "clear",
  ],
  [
    "overlay layer is a symlink to the checkout",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/lnk,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/k/ck/wt",
      links: { "own:/k/lnk": "/k/ck/wt" },
    },
    "used",
  ],
  [
    "overlay layer symlink resolves under the mounting namespace root",
    {
      foreign: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/lnk,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/ck/wt",
      links: { "ns:/k/lnk": "/ck/wt", "own:/k/lnk": "/elsewhere" },
    },
    "used",
  ],
  [
    "overlay layer that exists only in the inspector's namespace",
    {
      foreign:
        "62 10 0:51 / / rw - overlay ov rw,lowerdir=/var/lib/c/l1,upperdir=/var/lib/c/u,workdir=/var/lib/c/w\n",
      cwd: "/srv",
      target: "/ck/wt",
      links: {},
      missing: ["ns:/var/lib/c"],
    },
    "clear",
  ],
  [
    "relative overlay layer symlink",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/lnk,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/k/ck/wt",
      links: { "own:/k/lnk": "ck/./wt/" },
    },
    "used",
  ],
  [
    "upper directory behind a symlink",
    {
      own: "60 10 0:70 / /ow rw - overlay ov rw,lowerdir=/olow,upperdir=/up,workdir=/oup/w\n",
      cwd: "/oup/u/wt/sub",
      target: "/ow/wt",
      links: { "own:/up": "/oup/u" },
    },
    "used",
  ],
  [
    "missing overlay layer",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/moved,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/k/ck/wt",
      links: {},
      missing: ["own:/k/moved"],
    },
    "uncertain",
  ],
  [
    "overlay layer symlink loop",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/a,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/k/ck/wt",
      links: { "own:/k/a": "/k/b", "own:/k/b": "/k/a" },
    },
    "uncertain",
  ],
  [
    "overlay layer with dot-dot",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/x/../ck/wt,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/ck/wt",
    },
    "uncertain",
  ],
  [
    "resolved overlay layer with dot-dot",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/x/../ck/wt,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/ck/wt",
      links: {},
    },
    "used",
  ],
  [
    "unreadable overlay layer path keeps its text",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/k/ck/wt,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/k/ck/wt",
      links: {},
      denied: ["own:/k"],
    },
    "used",
  ],
  [
    "checkout path with a comma in an overlay layer",
    {
      own: "62 10 0:51 / /ovm rw - overlay ov rw,lowerdir=/x\\054y/wt,upperdir=/k/u,workdir=/k/w\n",
      cwd: "/ovm/sub",
      target: "/x,y/wt",
    },
    "used",
  ],
  [
    "bind of a deleted ancestor",
    { own: ext4("50", "10", "8:1", "/ck//deleted", "/app"), cwd: "/app/wt/x", target: "/ck/wt" },
    "used",
  ],
];
for (const [name, shape, expected] of shapes)
  void test(busy + name, () => assert.equal(verdict(shape), expected));

void test(busy + "nested mount names its mountpoint", () =>
  assert.equal(
    run({ own: tmpfs("70", "10", "0:80", "/ck/wt/cache"), target: "/ck/wt" }).uncertain,
    "/ck/wt/cache",
  ),
);

void test(busy + "inspector root differs from PID 1 root", () =>
  assert.equal(linuxPaths(fixture({ target: "/ck/wt", initRoot: 2n }).fs).complete, false),
);

// A namespace whose first task is chrooted. Its table omits mounts outside the chroot.
void test(busy + "prefer a namespace reader at its root over an earlier chroot", () => {
  const [jailed, free] =
    self === "3001" ? ["3002", "3003"] : self === "3002" ? ["3001", "3003"] : ["3001", "3002"];
  const fs = {
    read(path: string) {
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t0\nNSpid:\t" + self;
      if (path.endsWith("/stat")) return procStat();
      if (path.endsWith("/maps")) return "";
      if (path === "/proc/" + jailed + "/task/" + jailed + "/mountinfo")
        return "20 1 8:1 /jail / rw - ext4 data rw\n";
      if (path === "/proc/" + free + "/task/" + free + "/mountinfo")
        return rootMount + ext4("61", "10", "8:1", "/ck/wt/sub", "/app");
      if (path.endsWith("/mountinfo")) return rootMount + procMount;
      return fail("ENOENT");
    },
    list(path: string) {
      if (path === "/proc") return ["1", self, jailed, free];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    link(path: string) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      const ns = path.startsWith("/proc/" + jailed + "/") || path.startsWith("/proc/" + free + "/");
      if (path.endsWith("/ns/mnt")) return ns ? "mnt:[2]" : "mnt:[1]";
      if (path.endsWith("/root")) return path.startsWith("/proc/" + jailed + "/") ? "/jail" : "/";
      if (path.endsWith("/cwd")) return path.startsWith("/proc/" + free + "/") ? "/app" : "/";
      if (path.endsWith("/exe")) return "/usr/bin/example";
      return fail("ENOENT");
    },
    stat: () => ({ dev: 1n, ino: 1n }),
  };
  assert.equal(linuxPaths(fs).match?.("/ck/wt").active, true);
});

// Threads normally share the leader's fs_struct.
function threads(worker: { cwd: string; same: boolean }, leaderError?: string) {
  const leader = base + "/task/" + pid;
  const thread = base + "/task/9999";
  const reads: string[] = [];
  const fs = {
    read(path: string) {
      if (path.endsWith("/status"))
        return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self;
      if (path.endsWith("/stat")) return procStat();
      if (path.endsWith("/maps")) return "";
      if (path.endsWith("/mountinfo")) return rootMount + procMount;
      return fail("ENOENT");
    },
    list(path: string) {
      if (path === "/proc") return ["1", self, pid];
      if (path === base + "/task") return [pid, "9999"];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    link(path: string) {
      if (path.startsWith(thread)) reads.push("link:" + path.slice(thread.length));
      if (leaderError !== undefined && path.startsWith(leader + "/")) return fail(leaderError);
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === thread + "/cwd") return worker.cwd;
      if (path.endsWith("/exe")) return "/usr/bin/example";
      return "/";
    },
    stat(path: string) {
      if (path.startsWith(thread)) reads.push("stat:" + path.slice(thread.length));
      // A detached directory can have the leader's path text.
      return { dev: 1n, ino: path === thread + "/cwd" && !worker.same ? 7n : 1n };
    },
  };
  return { view: linuxPaths(fs), reads };
}
void test(busy + "thread sharing the leader's directories is not read again", () => {
  const { view, reads } = threads({ cwd: "/", same: true });
  assert.equal(view.match?.("/ck/wt").uncertain, undefined);
  assert.deepEqual(reads, ["link:/ns/mnt", "stat:/cwd", "stat:/root"]);
});
void test(busy + "thread with the leader's path text in another directory", () => {
  const { view } = threads({ cwd: "/", same: false });
  assert.equal(view.match?.("/ck/wt").uncertain, "/ck/wt");
});
void test(busy + "threads of an unreadable leader are not read", () => {
  const { view, reads } = threads({ cwd: "/", same: true }, "EACCES");
  assert.deepEqual(reads, []);
  assert.equal(view.complete, false);
});

function stacked(count: number) {
  let table = "";
  for (let i = 1; i <= count; i++) {
    const lower = i === 1 ? "/ck" : "/view" + (i - 1);
    table += [
      100 + i,
      10,
      "0:" + (100 + i),
      "/",
      "/view" + i,
      "rw - overlay overlay rw,lowerdir=" + lower + "\n",
    ].join(" ");
  }
  return table;
}
const alias = ext4("99", "10", "0:101", "/wt", "/alias");
for (const [name, shape, expected] of [
  ["C1 bind of an overlay view", { own: stacked(1) + alias, cwd: "/alias/sub" }, "used"],
  ["C2 overlay on an overlay view", { own: stacked(2), cwd: "/view2/wt/sub" }, "used"],
  [
    "C3 foreign bind of an overlay view",
    { own: stacked(1), foreign: alias, cwd: "/alias/sub" },
    "used",
  ],
  [
    "bind of a sibling directory in an overlay view stays clear",
    { own: stacked(1) + ext4("98", "10", "0:101", "/other", "/side"), cwd: "/side/sub" },
    "clear",
  ],
  ["seven stacked hops without a user stay clear", { own: stacked(7) }, "clear"],
  [
    "eight stacked hops at the cap with a visible user",
    { own: stacked(8), cwd: "/view8/wt/sub" },
    "used",
  ],
  ["eight stacked hops at the cap without a visible user", { own: stacked(8) }, "uncertain"],
  ["nine stacked hops exceed the cap without a visible user", { own: stacked(9) }, "uncertain"],
] as const)
  void test(busy + name, () => assert.equal(verdict({ target: "/ck/wt", ...shape }), expected));

for (const layer of ["overlay overlay rw,lowerdir=/ck", "fuse.bindfs /ck rw,allow_other"])
  for (const namespace of ["own", "foreign"])
    void test(busy + namespace + " subdirectory bind after unmounting " + layer, () => {
      const table = "90 10 0:95 /wt /alias rw - " + layer + "\n";
      const shape = { [namespace]: table, target: "/ck/wt", cwd: "/alias/sub" };
      assert.equal(verdict(shape), "used");
      assert.equal(run({ ...shape, target: "/ck/other" }).exposed, false);
    });

void test(busy + "bind mount directly on admin is nested (F1)", () => {
  const admin = "/repo/.git/worktrees/wt";
  const view = linuxPaths(
    fixture({
      own: ext4("99", "10", "8:2", "/backed", admin),
      target: "/ck/wt",
      links: { "own:/alias-admin": admin },
    }).fs,
  );
  const direct = view.match?.("/ck/wt", undefined, admin);
  assert.equal(direct?.nested, admin);
  assert.equal(direct.uncertain, admin);
  const viaLink = view.match?.("/ck/wt", undefined, "/alias-admin");
  assert.equal(viaLink?.nested, admin);
  assert.equal(viaLink.uncertain, admin);
  // A checkout mounted at its own path (e.g. a dedicated filesystem/subvolume) is not nested (R26).
  const dedicated = linuxPaths(
    fixture({ own: ext4("98", "10", "8:2", "/@wt", "/ck/wt"), target: "/ck/wt", mount: "98" }).fs,
  );
  const dedicatedMatch = dedicated.match?.("/ck/wt");
  assert.equal(dedicatedMatch?.nested, undefined);
  assert.equal(dedicatedMatch?.uncertain, undefined);
  assert.equal(dedicated.complete, true);
});

void test("WL-process-unknown-mount-namespace PID reuse or ns change before EACCES keeps (F2)", () => {
  const targetPid = self === "500" ? "501" : "500";
  const taskDir = "/proc/" + targetPid + "/task/" + targetPid;
  function runRace(
    mode:
      | "ns-eacces"
      | "ns-changed"
      | "start-changed"
      | "stat-unreadable"
      | "loop2-eacces"
      | "loop2-same-user",
  ) {
    let nsReads = 0;
    let statReads = 0;
    let loop1Done = false;
    const fs = {
      read(path: string) {
        if (path === "/proc/self/mountinfo") return rootMount + procMount;
        if (path === "/proc/self/status")
          return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
        if (path === taskDir + "/status") return "Name:\tcontainer\nUid:\t0\n";
        if (path === taskDir + "/stat") {
          if (mode === "stat-unreadable") return fail("EACCES");
          statReads++;
          if (mode === "start-changed" && statReads > 1) return procStat("200");
          if (mode === "loop2-same-user" && loop1Done) return procStat("200");
          return procStat("100");
        }
        if (path.endsWith("/stat")) return procStat("10");
        if (path === taskDir + "/maps" && mode === "loop2-eacces") return fail("EACCES");
        if (path.endsWith("/maps")) return "";
        if (path.endsWith("/status")) return "Name:\tinit\nUid:\t0\n";
        if (path.endsWith("/mountinfo")) return rootMount;
        return fail("ENOENT");
      },
      list(path: string) {
        if (path === "/proc") return ["1", self, targetPid];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        if (path === taskDir + "/fd" && mode === "loop2-eacces") return fail("EACCES");
        return [];
      },
      link(path: string) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path === taskDir + "/ns/mnt") {
          nsReads++;
          if (mode === "ns-eacces" && nsReads > 1) return fail("EACCES");
          if (mode === "ns-changed" && nsReads > 1) return "mnt:[2]";
          if (mode === "loop2-eacces" && loop1Done) return fail("EACCES");
          return "mnt:[1]";
        }
        if (path.endsWith("/ns/mnt")) return "mnt:[1]";
        if (
          path === taskDir + "/root" &&
          (mode === "ns-eacces" || mode === "ns-changed" || mode === "start-changed")
        )
          return fail("EACCES");
        if (path === taskDir + "/cwd") {
          if (mode === "loop2-same-user" && loop1Done) return "/ck/wt";
          loop1Done = true;
          return "/tmp";
        }
        if (path === taskDir + "/exe" && mode === "loop2-eacces") return fail("EACCES");
        if (path.endsWith("/root")) return "/";
        if (path.endsWith("/cwd")) return "/tmp";
        if (path.endsWith("/exe")) return "/usr/bin/sleep";
        return fail("ENOENT");
      },
      stat: () => ({ dev: 1n, ino: 1n }),
      mount: () => "10",
      privatePath: () => true,
    };
    const view = linuxPaths(fs);
    const m = view.match?.("/ck/wt");
    return {
      partial: view.partial,
      complete: view.complete,
      active: m?.active,
      uncertain: m?.uncertain,
    };
  }
  for (const mode of [
    "ns-eacces",
    "ns-changed",
    "start-changed",
    "stat-unreadable",
    "loop2-eacces",
  ] as const) {
    const res = runRace(mode);
    assert.equal(res.partial, true, mode);
  }
  const sameUser = runRace("loop2-same-user");
  assert.ok(sameUser.active === true || sameUser.partial === true, "loop2-same-user");
});

void test("WL-process-unknown-mount-namespace reader exit/reuse, unshare and comm with ') ' keep (B1, R08, R12)", () => {
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  const statLine = (p: string, comm: string, start: string) =>
    p + " (" + comm + ") S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 " + start + " 0 0\n";

  // B1: Reader pA exits at cwd (ENOENT), PID pA is reused in mnt:[3] before mountinfo read.
  {
    let reused = false;
    const view = linuxPaths({
      list(path) {
        if (path === "/proc") return ["1", self, pA, pB];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        return [];
      },
      read(path) {
        if (path === "/proc/self/mountinfo") return rootMount + procMount;
        if (path === "/proc/self/status")
          return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
        if (path === dA + "/mountinfo") return reused ? rootMount : withBind;
        if (path === dB + "/mountinfo") return withBind;
        if (path === dA + "/stat") return statLine(pA, "w", reused ? "200" : "100");
        if (path.endsWith("/stat")) return procStat("100");
        if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
        if (path.endsWith("/maps")) return "";
        return fail("ENOENT");
      },
      link(path) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path === dA + "/ns/mnt") return reused ? "mnt:[3]" : "mnt:[2]";
        if (path === dB + "/ns/mnt") return "mnt:[2]";
        if (path.endsWith("/ns/mnt")) return "mnt:[1]";
        if (path === dA + "/cwd") {
          if (!reused) {
            reused = true;
            return fail("ENOENT");
          }
          return "/";
        }
        if (path === dB + "/cwd") return "/mnt/wt";
        if (path.endsWith("/root")) return "/";
        if (path.endsWith("/cwd")) return "/tmp";
        if (path.endsWith("/exe")) return "/usr/bin/sleep";
        return fail("ENOENT");
      },
      stat(path) {
        if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
        if (path === "/mnt/wt") return fail("ENOENT");
        return { dev: 1n, ino: 1n };
      },
      mount: () => "10",
      privatePath: () => true,
    });
    const m = view.match?.("/ck/wt");
    assert.ok(m?.active === true || view.partial === true, "B1 reader exit then reuse must keep");
  }

  // R08: Reader pA calls unshare(CLONE_NEWNS) after loop 1 (same PID, same starttime, new ns).
  {
    let moved = false;
    const view = linuxPaths({
      list(path) {
        if (path === "/proc") return ["1", self, pA, pB];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        return [];
      },
      read(path) {
        if (path === "/proc/self/mountinfo") return rootMount + procMount;
        if (path === "/proc/self/status")
          return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
        if (path === dA + "/mountinfo") {
          moved = true;
          return rootMount;
        }
        if (path === dB + "/mountinfo") return withBind;
        if (path.endsWith("/stat")) return procStat("100");
        if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
        if (path.endsWith("/maps")) return "";
        return fail("ENOENT");
      },
      link(path) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path === dA + "/ns/mnt") return moved ? "mnt:[4]" : "mnt:[2]";
        if (path === dB + "/ns/mnt") return "mnt:[2]";
        if (path.endsWith("/ns/mnt")) return "mnt:[1]";
        if (path === dB + "/cwd") return "/mnt/wt";
        if (path.endsWith("/root")) return "/";
        if (path.endsWith("/cwd")) return "/tmp";
        if (path.endsWith("/exe")) return "/usr/bin/sleep";
        return fail("ENOENT");
      },
      stat(path) {
        if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
        if (path === "/mnt/wt") return fail("ENOENT");
        return { dev: 1n, ino: 1n };
      },
      mount: () => "10",
      privatePath: () => true,
    });
    const m = view.match?.("/ck/wt");
    assert.ok(m?.active === true || view.partial === true, "R08 reader unshare must keep");
  }

  // R12: comm containing ") " (including 21+ fake numeric fields) must use lastIndexOf(") ").
  for (const comm of [
    "a) b",
    "x) 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21",
    ") ",
    "a (b) c",
    "new\nline",
  ]) {
    let cwdReads = 0;
    let statReads = 0;
    const view = linuxPaths({
      list(path) {
        if (path === "/proc") return ["1", self, pA];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        return [];
      },
      read(path) {
        if (path === "/proc/self/mountinfo") return rootMount + procMount;
        if (path === "/proc/self/status")
          return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
        if (path === dA + "/stat") {
          statReads++;
          return statLine(
            pA,
            comm,
            cwdReads >= 2 || (statReads > 1 && cwdReads >= 1) ? "200" : "100",
          );
        }
        if (path.endsWith("/stat")) return procStat("10");
        if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
        if (path.endsWith("/maps")) return "";
        return fail("ENOENT");
      },
      link(path) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path.endsWith("/ns/mnt")) return "mnt:[1]";
        if (path === dA + "/cwd") {
          cwdReads++;
          return cwdReads === 1 ? "/tmp" : "/ck/wt";
        }
        if (path.endsWith("/root")) return "/";
        if (path.endsWith("/cwd")) return "/tmp";
        if (path.endsWith("/exe")) return "/usr/bin/sleep";
        return fail("ENOENT");
      },
      stat(path) {
        if (path === dA + "/cwd") return cwdReads <= 1 ? { dev: 1n, ino: 2n } : wtId;
        if (path === "/tmp") return { dev: 1n, ino: 2n };
        if (path === "/ck/wt") return wtId;
        return { dev: 1n, ino: 1n };
      },
      mount: () => "10",
      privatePath: () => true,
    });
    const m = view.match?.("/ck/wt");
    assert.ok(m?.active === true || view.partial === true, "R12 reuse with comm=" + comm);
  }

  // Control: stable comm containing ") " must parse cleanly and not cause false Keep.
  const stable = linuxPaths({
    list(path) {
      if (path === "/proc") return ["1", self, pA];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path === dA + "/stat") return statLine(pA, "a) b", "100");
      if (path.endsWith("/stat")) return procStat("10");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat: () => ({ dev: 1n, ino: 1n }),
    mount: () => "10",
    privatePath: () => true,
  });
  assert.equal(stable.complete, true);
  assert.equal(stable.partial, false);
});

void test("WL-process-unknown-mount-namespace reader PID reused before mountinfo, then exits, keeps (#579)", () => {
  // Reader pA of mnt:[2] passes the first loop. Its PID is reused before its
  // mountinfo is read, so the table comes from the new process and lacks the
  // bind that pB uses. The new process then exits before the final check, so
  // only the snapshot re-read notices that the table is stale.
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let phase: "live" | "exited" = "live";
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return phase === "live" ? ["1", self, pA, pB] : ["1", self, pB];
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === dA + "/mountinfo") {
        phase = "exited";
        return rootMount;
      }
      if (path === dB + "/mountinfo") return withBind;
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(m?.active === true || view.partial === true, "stale reader table must keep");
});

void test("WL-process-unknown-mount-namespace third foreign namespace reader goes stale, keeps (#621)", () => {
  // Three foreign mount namespaces (mnt:[2], mnt:[3], mnt:[4]) produce four
  // entries in snapshots (self + three foreign). The first two foreign readers
  // stay stable while the third (pA of mnt:[4]) has its PID reused before
  // mountinfo and then exits; re-reading only the first two snapshots misses it.
  const [p1 = "500", p2 = "501", pA = "502", pB = "503"] = [
    "500",
    "501",
    "502",
    "503",
    "504",
  ].filter((p) => p !== self);
  const d1 = "/proc/" + p1 + "/task/" + p1;
  const d2 = "/proc/" + p2 + "/task/" + p2;
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let phase: "live" | "exited" = "live";
  const view = linuxPaths({
    list(path) {
      if (path === "/proc")
        return phase === "live" ? ["1", self, p1, p2, pA, pB] : ["1", self, p1, p2, pB];
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === d1 + "/mountinfo" || path === d2 + "/mountinfo") return rootMount;
      if (path === dA + "/mountinfo") {
        phase = "exited";
        return rootMount;
      }
      if (path === dB + "/mountinfo") return withBind;
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === d1 + "/ns/mnt") return "mnt:[2]";
      if (path === d2 + "/ns/mnt") return "mnt:[3]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[4]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(
    m?.active === true || view.partial === true,
    "third foreign namespace stale reader must keep",
  );
});

void test("WL-process-unknown-mount-namespace foreign mount table changes during task inspection, keeps (#621)", () => {
  // Reader pA of mnt:[2] stays alive with a stable mount table through the
  // mountinfo reads. During task inspection of pB (its fd listing), mnt:[2]
  // mounts /ck/wt at /mnt/wt and pB holds an open fd there. Only a snapshot
  // re-read after task inspection catches the change and triggers a second scan.
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let mounted = false;
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return ["1", self, pA, pB];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      if (path === dB + "/fd") {
        mounted = true;
        return ["3"];
      }
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path === dA + "/mountinfo") return mounted ? withBind : rootMount;
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/fd/3") return "/mnt/wt/file";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path === "/ck/wt" || path === dB + "/fd/3" || path === dB + "/root/mnt/wt/file")
        return wtId;
      if (path === "/mnt/wt/file") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(
    m?.active === true || view.partial === true,
    "mount change during task inspection must keep",
  );
});

void test("WL-process-unknown-mount-namespace earlier foreign namespace reader goes stale while later ones stay valid, keeps (#621)", () => {
  // Four foreign mount namespaces (mnt:[2]..mnt:[5]) produce five entries in
  // snapshots (self + four foreign). The earliest foreign reader (pA of mnt:[2])
  // goes stale while mnt:[3], mnt:[4], and mnt:[5] stay valid, killing suffix
  // slices such as slice(-1), slice(-2), and slice(-3).
  const [pA = "500", pB = "501", p3 = "502", p4 = "503", p5 = "504"] = [
    "500",
    "501",
    "502",
    "503",
    "504",
    "505",
  ].filter((p) => p !== self);
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const d3 = "/proc/" + p3 + "/task/" + p3;
  const d4 = "/proc/" + p4 + "/task/" + p4;
  const d5 = "/proc/" + p5 + "/task/" + p5;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let phase: "live" | "exited" = "live";
  const view = linuxPaths({
    list(path) {
      if (path === "/proc")
        return phase === "live" ? ["1", self, pA, pB, p3, p4, p5] : ["1", self, pB, p3, p4, p5];
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === d3 + "/mountinfo" || path === d4 + "/mountinfo" || path === d5 + "/mountinfo")
        return rootMount;
      if (path === dA + "/mountinfo") {
        phase = "exited";
        return rootMount;
      }
      if (path === dB + "/mountinfo") return withBind;
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path === d3 + "/ns/mnt") return "mnt:[3]";
      if (path === d4 + "/ns/mnt") return "mnt:[4]";
      if (path === d5 + "/ns/mnt") return "mnt:[5]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(
    m?.active === true || view.partial === true,
    "earlier foreign namespace stale reader must keep",
  );
});

void test("WL-process-unknown-mount-namespace /proc/self/mountinfo changes during scan, keeps (#621)", () => {
  // The inspector's own /proc/self/mountinfo (index 0 of snapshots) changes
  // during task inspection when a bind mount of /ck/wt appears at /mnt/wt and
  // pA holds an open fd there. Skipping index 0 (e.g. slice(1)) misses it.
  const pA = self === "500" ? "501" : "500";
  const dA = "/proc/" + pA + "/task/" + pA;
  const withBind = rootMount + procMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let mounted = false;
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return ["1", self, pA];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      if (path === dA + "/fd") {
        mounted = true;
        return ["3"];
      }
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return mounted ? withBind : rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dA + "/fd/3") return "/mnt/wt/file";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path === "/ck/wt" || path === dA + "/fd/3" || path === "/mnt/wt/file") return wtId;
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(m?.active === true || view.partial === true, "self mountinfo change must keep");
});

void test("WL-process-unknown-mount-namespace foreign reader exits during another task's inspection, keeps (#621)", () => {
  // Reader pA of mnt:[2] stays alive through the mountinfo reads with a stale
  // table lacking the bind, then exits while pB's fds are inspected. Only a
  // snapshot re-read after task inspection catches the ENOENT and rescans.
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let phase: "live" | "exited" = "live";
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return phase === "live" ? ["1", self, pA, pB] : ["1", self, pB];
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      if (path === dB + "/fd") {
        phase = "exited";
        return [];
      }
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === dA + "/mountinfo") return rootMount;
      if (path === dB + "/mountinfo") return withBind;
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path.startsWith("/proc/" + pA + "/") && phase === "exited") return fail("ENOENT");
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(
    m?.active === true || view.partial === true,
    "foreign reader exit during task inspection must keep",
  );
});

void test("WL-process-unknown-mount-namespace foreign mount table changes during task starttime re-check, keeps (#621)", () => {
  // Mount table in mnt:[2] stays unchanged through mountinfo reads and task
  // inspection, then changes when pB's stat is re-read in the starttime/ns
  // re-check loop. Moving the snapshot re-read before the starttime/ns re-check
  // misses the change.
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let bStatReads = 0;
  let mounted = false;
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return ["1", self, pA, pB];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path === dA + "/mountinfo") return mounted ? withBind : rootMount;
      if (path === dB + "/stat") {
        bStatReads++;
        if (bStatReads >= 2) mounted = true;
        return procStat("100");
      }
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(
    m?.active === true || view.partial === true,
    "mount change during starttime re-check must keep",
  );
});

void test("WL-process-unknown-mount-namespace chrooted foreign reader never counts as full coverage (F3)", () => {
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  function runChroot(peer: "unreadable" | "second-chroot" | "alone") {
    const fs = {
      read(path: string) {
        if (path === "/proc/self/mountinfo") return rootMount + procMount;
        if (path === "/proc/self/status")
          return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
        if (path === "/proc/" + pA + "/task/" + pA + "/mountinfo")
          return "20 1 8:1 /chroot / rw - ext4 data rw\n";
        if (path === "/proc/" + pB + "/task/" + pB + "/mountinfo")
          return (
            "21 1 8:1 /other / rw - ext4 data rw\n" + ext4("61", "21", "8:1", "/ck/wt", "/bind")
          );
        if (path.endsWith("/stat")) return procStat("100");
        if (path.endsWith("/status")) return "Name:\tother\nUid:\t99999\n";
        if (path.endsWith("/maps")) return "";
        return fail("ENOENT");
      },
      list(path: string) {
        if (path === "/proc") return peer === "alone" ? ["1", self, pA] : ["1", self, pA, pB];
        if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
        return [];
      },
      link(path: string) {
        if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
        if (path.startsWith("/proc/" + pA + "/") || path.startsWith("/proc/" + pB + "/")) {
          if (path.endsWith("/ns/mnt")) return "mnt:[2]";
          if (path === "/proc/" + pA + "/task/" + pA + "/root") return "/chroot";
          if (path === "/proc/" + pB + "/task/" + pB + "/root")
            return peer === "unreadable" ? fail("EACCES") : "/other";
          if (path.endsWith("/cwd")) return "/";
          if (path.endsWith("/exe")) return "/usr/bin/sleep";
        }
        if (path.endsWith("/ns/mnt")) return "mnt:[1]";
        if (path.endsWith("/root")) return "/";
        if (path.endsWith("/cwd")) return "/";
        if (path.endsWith("/exe")) return "/usr/bin/sleep";
        return fail("ENOENT");
      },
      stat: () => ({ dev: 1n, ino: 1n }),
      mount: () => "10",
      privatePath: () => true,
    };
    return linuxPaths(fs);
  }
  for (const peer of ["unreadable", "second-chroot", "alone"] as const) {
    const view = runChroot(peer);
    assert.equal(view.partial, true, peer);
    assert.equal(view.complete, false, peer);
  }
});

void test("WL-process-unknown-mount-namespace non-ENOENT error on snapshot re-read keeps (#630)", () => {
  // Reader pA of mnt:[2] returns a stale table lacking the bind on the first
  // mountinfo read, then its snapshot re-read fails with EIO (not ENOENT).
  // The catch block must still set changed = true so the scan keeps.
  const [pA, pB] =
    self === "500" ? ["501", "502"] : self === "501" ? ["500", "502"] : ["500", "501"];
  const dA = "/proc/" + pA + "/task/" + pA;
  const dB = "/proc/" + pB + "/task/" + pB;
  const withBind = rootMount + ext4("20", "10", "8:1", "/ck/wt", "/mnt/wt");
  const wtId = { dev: 1n, ino: 7n };
  let aMountReads = 0;
  const view = linuxPaths({
    list(path) {
      if (path === "/proc") return ["1", self, pA, pB];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + String(process.getuid?.()) + "\nNSpid:\t" + self + "\n";
      if (path === dA + "/mountinfo") {
        aMountReads++;
        if (aMountReads === 1) return rootMount;
        if (aMountReads === 2) return fail("EIO");
        return withBind;
      }
      if (path.endsWith("/stat")) return procStat("100");
      if (path.endsWith("/status")) return "Name:\tw\nUid:\t" + String(process.getuid?.()) + "\n";
      if (path.endsWith("/maps")) return "";
      return fail("ENOENT");
    },
    link(path) {
      if (path.endsWith("/ns/pid")) return "pid:[4026531836]";
      if (path === dA + "/ns/mnt" || path === dB + "/ns/mnt") return "mnt:[2]";
      if (path.endsWith("/ns/mnt")) return "mnt:[1]";
      if (path === dB + "/cwd") return "/mnt/wt";
      if (path.endsWith("/root")) return "/";
      if (path.endsWith("/cwd")) return "/tmp";
      if (path.endsWith("/exe")) return "/usr/bin/sleep";
      return fail("ENOENT");
    },
    stat(path) {
      if (path === "/ck/wt" || path === dB + "/cwd" || path === dB + "/root/mnt/wt") return wtId;
      if (path === "/mnt/wt") return fail("ENOENT");
      return { dev: 1n, ino: 1n };
    },
    mount: () => "10",
    privatePath: () => true,
  });
  const m = view.match?.("/ck/wt");
  assert.ok(m?.active === true || view.partial === true, "non-ENOENT snapshot re-read must keep");
});

for (const type of ["overlay overlay rw,lowerdir=/gone", "fuse.bindfs /gone rw"])
  for (const returns of [true, false])
    void test(
      "WL-mount-reexposure-fixtures vanished " + type + " returns " + String(returns),
      () => {
        const { fs } = fixture({ target: "/ck/wt", own: "40 10 0:90 / /view rw - " + type + "\n" });
        let reads = 0;
        const view = linuxPaths({
          ...fs,
          ...(type.startsWith("fuse.")
            ? {
                directory(path) {
                  if (path === "/gone" && (++reads === 1 || !returns)) return fail("ENOENT");
                  return true;
                },
              }
            : {
                symlink(path) {
                  if (path === "/gone" && (++reads === 1 || !returns)) return fail("ENOENT");
                  return undefined;
                },
              }),
        });
        assert.equal(view.match?.("/ck/wt").exposed, true);
        assert.equal(reads, 2);
      },
    );

for (const [name, expected] of [
  ["mapped file", "active"],
  ["chroot", "active"],
  ["live thread", "active"],
  ["inherited fd", "active"],
  ["unstable table", "partial"],
  ["unreadable maps", "uncertain"],
  ["sibling", "clear"],
  ["vanished task", "clear"],
] as const)
  void test("WL-mount-reexposure-fixtures " + name, () => {
    const target = "/ck/wt";
    const { fs } = fixture({
      target,
      ...(name === "chroot" ? {} : { foreign: ext4("21", "10", "8:1", target, "/app") }),
      cwd: name === "sibling" ? target + "2" : "/",
    });
    let changes = 0;
    let vanished = false;
    const view = linuxPaths({
      ...fs,
      list(path) {
        if (path === "/proc" && vanished) return ["1", self];
        if (path === base + "/task" && name === "live thread") return ["9999"];
        if (path === "/proc/1/task/1/fd" && name === "inherited fd") return ["3"];
        return fs.list(path);
      },
      read(path) {
        if (path.startsWith(base + "/")) {
          if (name === "vanished task" && path.endsWith("/stat")) {
            vanished = true;
            return fail("ENOENT");
          }
          if (path.endsWith("/maps")) {
            if (name === "mapped file")
              return "00400000-00401000 r--p 00000000 08:01 1 /app/lib.so";
            if (name === "unreadable maps") return fail("EACCES");
          }
          if (name === "unstable table" && path.endsWith("/mountinfo"))
            return fs.read(path) + tmpfs(String(80 + changes++), "10", "0:90", "/other");
        }
        return fs.read(path);
      },
      link(path) {
        if (path.startsWith(base + "/") && path.endsWith("/root") && name === "chroot")
          return target;
        if (path === base + "/task/9999/cwd" && name === "live thread") return "/app";
        if (path === "/proc/1/task/1/fd/3") return "/app/file";
        return fs.link(path);
      },
    });
    const m = view.match?.(target);
    assert.ok(m);
    if (expected === "active") {
      assert.equal(view.partial, false);
      assert.equal(m.active, true);
    } else if (expected === "partial") {
      assert.equal(view.partial, true);
    } else if (expected === "uncertain") {
      assert.equal(view.partial, false);
      assert.equal(m.active, false);
      assert.notEqual(m.uncertain, undefined);
    } else {
      assert.equal(view.partial, false);
      assert.equal(m.active, false);
      assert.equal(m.uncertain, undefined);
    }
  });

void test("WL-mount-reexposure-fixtures foreign btrfs and cifs/smb3 non-VFS sbOptions stay clear", () => {
  for (const [desc, foreignTable, missing] of [
    [
      "btrfs missing subvol",
      "900 899 0:44 /@machines/c / rw - btrfs /dev/nvme1n1p2 rw,subvol=/@machines/c\n",
      ["ns:/@machines/c"],
    ],
    [
      "btrfs subvol colliding lexically with checkout",
      "900 899 0:44 /work/wt / rw - btrfs /dev/nvme1n1p2 rw,subvol=/work/wt\n",
      [],
    ],
    [
      "cifs unc and prefixpath",
      rootMount +
        "901 10 0:45 / /mnt/c rw - cifs //server/share rw,unc=//server/share,prefixpath=/sub\n",
      ["ns://server/share", "ns:/sub"],
    ],
    [
      "smb3 unc and prefixpath",
      rootMount +
        "902 10 0:46 / /mnt/s rw - smb3 //server/share rw,unc=//server/share,prefixpath=/sub\n",
      ["ns://server/share", "ns:/sub"],
    ],
  ] as const) {
    const { fs } = fixture({
      target: "/work/wt",
      own: ext4("20", "10", "8:2", "/", "/work"),
      foreign: "",
      links: {},
      missing: [...missing],
    });
    const m = linuxPaths({
      ...fs,
      read(path) {
        if (path.startsWith(base) && path.endsWith("/mountinfo")) return foreignTable;
        return fs.read(path);
      },
    }).match?.("/work/wt");
    assert.ok(m, desc);
    assert.equal(m.exposed, false, desc);
    assert.equal(m.uncertain, undefined, desc);
  }
});

void test("WL-mount-reexposure-fixtures local export overlapping via bind mount keeps", () => {
  for (const [desc, bindRoot, kind, tableText, expectedExposed, missing] of [
    ["nfs bind export", "/work", "nfs", "/srv/share *(rw)\n", true, []],
    ["smb bind export", "/work", "smb", "[share]\npath = /srv/share\n", true, []],
    ["unrelated bind export", "/other", "nfs", "/srv/share *(rw)\n", false, []],
    ["unresolvable export path", "/other", "nfs", "/gone *(rw)\n", true, ["own:/gone"]],
  ] as const) {
    const { fs } = fixture({
      target: "/work/wt",
      own: "20 10 8:1 " + bindRoot + " /srv/share rw - ext4 /dev/sda1 rw\n",
      ...(missing.length ? { links: {}, missing: [...missing] } : {}),
    });
    const m = linuxPaths({
      ...fs,
      readTable: (k) => (k === kind ? tableText : ""),
    }).match?.("/work/wt");
    assert.ok(m, desc);
    assert.equal(m.exposed, expectedExposed, desc);
    assert.equal(m.uncertain !== undefined, expectedExposed, desc);
  }
});

void test("WL-mount-reexposure-fixtures foreign FUSE probes.directory resolves symlinks in foreign namespace", () => {
  const { fs } = fixture({
    target: "/ck/wt",
    foreign: "90 10 0:95 / /view rw - fuse.bindfs /lnk rw,user_id=1000,group_id=1000\n",
    links: { "ns:/lnk": "/ck" },
  });
  const probed: string[] = [];
  const m = linuxPaths({
    ...fs,
    directory(path) {
      probed.push(path);
      // Simulates an absolute symlink resolved against inspector's root being non-dir
      // while the resolved foreign target is a directory.
      if (path === reader + "/lnk") return false;
      return path === reader + "/ck";
    },
  }).match?.("/ck/wt");
  assert.ok(m);
  assert.equal(m.exposed, true);
  assert.deepEqual(probed, [reader + "/ck"]);

  // EACCES on symlink + directory probe still fails closed (Y50).
  const { fs: deniedFs } = fixture({
    target: "/ck/wt",
    foreign:
      "91 10 0:96 / /pub rw - fuse.sshfs /var/lib/private/x rw,user_id=0,group_id=0,allow_other\n",
    links: {},
    denied: ["ns:/var/lib/private"],
  });
  const deniedMatch = linuxPaths({
    ...deniedFs,
    directory(path) {
      if (path === reader + "/var/lib/private/x") return fail("EACCES");
      return true;
    },
  }).match?.("/ck/wt");
  assert.ok(deniedMatch);
  assert.equal(deniedMatch.exposed, true);
});

void test("WL-mount-reexposure-fixtures scan snapshots both local tables and resolves exports once", () => {
  const { fs } = fixture({ target: "/ck/wt", links: { "own:/alias": "/ck" } });
  const calls: string[] = [];
  const view = linuxPaths({
    ...fs,
    readTable(kind) {
      calls.push(kind);
      return kind === "nfs" ? "/other *(rw)" : "[docs]\npath = /alias/wt";
    },
  });
  assert.equal(view.match?.("/ck/wt").uncertain, "/ck/wt");
  assert.equal(view.match("/ck/wt2").exposed, false);
  assert.deepEqual(calls, ["nfs", "smb"]);
});

void test("WL-mount-reexposure-fixtures local export ancestor of nested bind mount keeps at matcher and gate levels", async () => {
  const table = parseMounts(
    [
      "1 0 8:1 / / rw - ext4 disk rw",
      "2 1 8:2 / /work rw - ext4 data rw",
      "3 1 8:2 / /srv/share/projects rw - ext4 data rw",
    ].join("\n"),
  );
  const target = "/work/wt";
  const cases = [
    ["smb ancestor export", "smb", "[share]\npath = /srv/share\n", true],
    ["nfs crossmnt ancestor export", "nfs", "/srv/share *(rw,crossmnt)\n", true],
    ["smb direct bind export", "smb", "[share]\npath = /srv/share/projects\n", true],
    ["nfs direct bind export", "nfs", "/srv/share/projects *(rw)\n", true],
    ["smb sibling control", "smb", "[share]\npath = /srv/share2\n", false],
    ["nfs sibling control", "nfs", "/srv/share2 *(rw,crossmnt)\n", false],
  ] as const;

  for (const [desc, kind, tableText, shouldKeep] of cases) {
    const matcher = mountMatcher([table], new Set(), lexical, {
      readTable: (k) => (k === kind ? tableText : ""),
    });
    const m = matcher(target);
    assert.equal(m.active, false, desc);
    assert.equal(m.exposed, true, desc);
    assert.equal(m.uncertain !== undefined, shouldKeep, desc);

    const decision = await checkoutProcessGate.check(
      {
        entry: { path: target },
        target,
        options: {},
        processes: () =>
          Promise.resolve({
            paths: [],
            complete: true,
            partial: false,
            match: (path: string) => matcher(path),
          }),
      } as never,
      { candidates: [{ target } as never] },
    );
    if (shouldKeep) {
      assert.equal(decision?.reason, "unknown-checkout-process", desc);
    } else {
      assert.equal(decision, undefined, desc);
    }
  }
});
