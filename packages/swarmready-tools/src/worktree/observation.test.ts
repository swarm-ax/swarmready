import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { first, idleProcessMount, makeFixture } from "../test/retire-e2e-fixture.ts";
import { lockFixtureRoot } from "../test/worktree-process.ts";
import { gate as checkoutProcessGate } from "./gates/checkout-process.ts";
import * as observation from "./observation.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { retire } from "./retire.ts";
import { createLinuxStallWitness, procWitnessScope, StalledWitnessError } from "./stall-witness.ts";

const busy = "WL-checkout-process ";
const self = String(process.pid);
const other = self === "2149" ? "2148" : "2149";
function fixture({
  status = "NSpid:\t" + self,
  options = "rw",
  init = true,
  denied = "",
  namespace = "pid:[4026531836]",
} = {}) {
  function check(path: string) {
    if (path === denied) throw Object.assign(new Error(), { code: "EACCES" });
  }
  return {
    stat: () => ({ dev: 1n, ino: 2n }),
    read: (path: string) =>
      path.endsWith("status")
        ? status
        : path.endsWith("/stat")
          ? "1 (w) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n"
          : "10 1 8:1 / / rw - ext4 disk rw\n52 43 0:25 / /proc rw,nosuid - proc proc " +
            options +
            "\n",
    list: (path: string) => {
      check(path);
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return path === "/proc" ? [self, other, ...(init ? ["1"] : [])] : ["5"];
    },
    link: (path: string) => {
      check(path);
      if (path.endsWith("/root")) return "/";
      return path.endsWith("ns/pid") ? namespace : path.endsWith("cwd") ? "/tmp" : "/checkout/open";
    },
  };
}
for (const [name, settings] of Object.entries({
  "nested NSpid": { status: "NSpid:\t2000\t" + self },
  "remounted PID namespace": { namespace: "pid:[4026533000]" },
  "init absent": { init: false },
  "status missing NSpid": { status: "" },
  "hidepid numeric": { options: "rw,hidepid=2" },
  "hidepid invisible": { options: "rw,hidepid=invisible" },
  "subset pid": { options: "rw,subset=pid" },
  "same user cwd EACCES": { denied: "/proc/" + other + "/task/" + other + "/cwd" },
  "same user fd EACCES": { denied: "/proc/" + other + "/task/" + other + "/fd" },
  "same user fd link EACCES": { denied: "/proc/" + other + "/task/" + other + "/fd/5" },
}))
  void test(busy + name, () =>
    assert.equal(observation.linuxPaths(fixture(settings)).complete, false),
  );
void test(busy + "Linux complete view includes descriptors", () => {
  const result = observation.linuxPaths(fixture({ options: "rw,hidepid=off" }));
  assert.ok(result.complete);
  assert.ok(result.paths.includes("/checkout/open"));
});

const checkout = "/checkout";
const scoped = { visibility: "same-uid-visible" } as const;
const childMount = "77 76 8:2 / / rw - ext4 disk rw\n";
const hostRoot = "10 1 8:1 / / rw - ext4 disk rw\n";
const relativeOverlay = "77 76 0:44 / / rw - overlay overlay rw,lowerdir=relative\n";
function scopedFixture({
  name = "worker",
  child = false,
  mountinfo = childMount,
  handle,
}: { name?: string; child?: boolean; mountinfo?: string; handle?: string } = {}) {
  const base = "/proc/" + other;
  const thread = base + "/task/999";
  const fs = fixture();
  const uid = process.getuid?.() ?? -1;
  function denied(): never {
    throw Object.assign(new Error(), { code: "EACCES" });
  }
  return {
    ...fs,
    stat: (path: string) =>
      path === thread + "/cwd" && handle === "cwd"
        ? { dev: 1n, ino: 3n }
        : path === "/checkout/file" && handle === "cwd"
          ? { dev: 1n, ino: 3n }
          : fs.stat(),
    list: (path: string) => {
      assert.ok(!path.startsWith("/proc/1/") || path === "/proc/1/task");
      assert.notEqual(path, thread + "/fd");
      return path === base + "/task" && handle !== undefined ? [other, "999"] : fs.list(path);
    },
    read: (path: string) => {
      if (path === "/proc/1/status") return "Uid:\t" + (uid + 1) + "\t" + (uid + 1);
      if (path === base + "/status")
        return (
          "Uid:\t" +
          uid +
          "\t" +
          uid +
          "\nName:\t" +
          name +
          "\nNSpid:\t" +
          other +
          (child ? "\t2" : "") +
          "\n"
        );
      if (path.startsWith(base + "/") && path.endsWith("/mountinfo")) return mountinfo;
      if (path.endsWith("/maps"))
        return handle === "maps" && path === base + "/task/" + other + "/maps"
          ? "1-2 r--p 0 0:0 0 /checkout/file\n"
          : "";
      return fs.read(path);
    },
    link: (path: string) => {
      if (
        path === "/proc/1/task/1/ns/mnt" ||
        (handle === undefined && path === base + "/task/" + other + "/ns/mnt")
      )
        denied();
      if (path.startsWith("/proc/1/")) assert.fail("Read another user's process links");
      if (path.endsWith("/ns/mnt") && handle === "foreign")
        return path.startsWith(base) ? "mnt:[2]" : "mnt:[1]";
      if (path === thread + "/" + handle) return "/checkout/file";
      if (handle === "fd/5" && path === base + "/task/" + other + "/fd/5") return "/checkout/file";
      if (path.endsWith("/exe")) return "/bin/tool";
      return path.endsWith("/fd/5") ? "socket:[1]" : fs.link(path);
    },
  };
}

void test(busy + "strict still fails closed on another user's mount namespace", () => {
  const view = observation.linuxPaths(scopedFixture({ handle: "outside" }));
  assert.equal(view.partial, true);
  assert.equal(view.match?.(checkout).linuxProcessEvidence, undefined);
});

for (const handle of ["cwd", "fd/5", "maps", "foreign"]) {
  void test(busy + "same UID inspects " + handle + " with aggregate evidence", () => {
    const view = observation.linuxPaths(scopedFixture({ handle }), undefined, scoped);
    const match = view.match?.(checkout);
    assert.ok(match);
    assert.equal(view.partial, false);
    assert.equal(match.active, handle !== "foreign");
    assert.deepEqual(match.linuxProcessEvidence, {
      ...scoped,
      sameUid: 1,
      sameUidAllowlisted: 0,
      sameUidContainerVerified: 0,
      sameUidDenied: 0,
      otherUidSkipped: 1,
      foreignNamespaces: handle === "foreign" ? 1 : 0,
    });
  });
}

void test(busy + "unreadable host PID requires the configured allowlist", () => {
  const match = observation.linuxPaths(
    scopedFixture({ name: "ssh-agent" }),
    undefined,
    scoped,
  ).match;
  assert.ok(match);
  assert.equal(match(checkout).uncertain, undefined);
  assert.equal(match(checkout).linuxProcessEvidence?.sameUidAllowlisted, 1);
  assert.equal(match(checkout, []).uncertain, "unreadable same-UID process");
  assert.equal(match(checkout, []).linuxProcessEvidence?.sameUidDenied, 1);
});

void test(busy + "same UID matches any credential in the status line", () => {
  const fs = scopedFixture({ handle: "maps" });
  const uid = process.getuid?.() ?? -1;
  const status = "/proc/" + other + "/status";
  const view = observation.linuxPaths(
    {
      ...fs,
      read: (path) =>
        path === status
          ? "Uid:\t" + (uid + 1) + "\t" + (uid + 1) + "\t" + (uid + 1) + "\t" + uid
          : fs.read(path),
    },
    undefined,
    scoped,
  );
  assert.equal(view.match?.(checkout).active, true);
});

void test(busy + "same-UID scan retries a recycled PID and rejects an unstable snapshot", () => {
  const fs = scopedFixture({ child: true });
  let reads = 0;
  const view = observation.linuxPaths(
    {
      ...fs,
      read: (path) =>
        path === "/proc/" + other + "/stat"
          ? fs.read(path).replace("100", String(++reads))
          : fs.read(path),
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(reads, 6);
  assert.equal(view.partial, true);
  assert.equal(view.partialReason, "changed:task-pid-reused (attempts=3/3)");
});

for (const pid of ["1", other]) {
  void test(
    busy + "exited PID during same-UID scan leaves a complete snapshot (" + pid + ")",
    () => {
      const fs = scopedFixture({ handle: "outside" });
      let reads = 0;
      const view = observation.linuxPaths(
        {
          ...fs,
          read(path) {
            if (path === "/proc/" + pid + "/stat" && ++reads === 2)
              throw Object.assign(new Error(), { code: "ENOENT" });
            return fs.read(path);
          },
        },
        undefined,
        scoped,
      );
      assert.equal(reads, 2);
      assert.equal(view.partial, false);
    },
  );
}

for (const [name, mountinfo, verified] of [
  ["disjoint", childMount, true],
  ["host mount namespace", hostRoot, false],
  ["host bind", childMount + "78 77 8:1 /checkout /data rw - ext4 disk rw\n", false],
  ["relative overlay", relativeOverlay, false],
  ["invalid table", "invalid", false],
] as const) {
  void test(busy + "unreadable child PID with " + name, () => {
    const fs = scopedFixture({ child: true, mountinfo, name: "ssh-agent" });
    const match = observation
      .linuxPaths(fs, undefined, { ...scoped, containerInspectionComplete: true })
      .match?.(checkout);
    assert.ok(match?.linuxProcessEvidence);
    assert.equal(match.uncertain, verified ? undefined : "unreadable same-UID process");
    assert.equal(match.linuxProcessEvidence.sameUidContainerVerified, Number(verified));
    assert.equal(match.linuxProcessEvidence.sameUidDenied, Number(!verified));
  });
}

for (const exited of [true, false]) {
  void test(busy + "missing child thread mountinfo with exited=" + String(exited), () => {
    const fs = scopedFixture({ child: true });
    const task = "/proc/" + other + "/task";
    const thread = task + "/999";
    let missing = false;
    const view = observation.linuxPaths(
      {
        ...fs,
        list: (path) => (path === task ? [other, "999"] : fs.list(path)),
        link(path) {
          if (path === thread + "/ns/mnt") throw Object.assign(new Error(), { code: "EACCES" });
          return fs.link(path);
        },
        read(path) {
          if (path === thread + "/mountinfo" || (path === thread + "/stat" && missing && exited)) {
            missing = true;
            throw Object.assign(new Error(), { code: "ENOENT" });
          }
          return fs.read(path);
        },
      },
      undefined,
      { ...scoped, containerInspectionComplete: true },
    );
    assert.ok(missing);
    assert.equal(view.partial, false);
    const result = view.match?.(checkout);
    assert.ok(result?.linuxProcessEvidence);
    assert.equal(result.linuxProcessEvidence.sameUidContainerVerified, Number(exited));
    assert.equal(result.linuxProcessEvidence.sameUidDenied, Number(!exited));
  });
}

function childProofFixture() {
  const fs = scopedFixture({ child: true });
  const pids = [other, ...["3001", "3002", "3003"].filter((pid) => pid !== self).slice(0, 2)];
  const tasks = pids.flatMap((pid) =>
    [pid, pid + "0"].map((tid) => "/proc/" + pid + "/task/" + tid),
  );
  const denied = () => Object.assign(new Error(), { code: "EACCES" });
  return {
    ...fs,
    tasks,
    list(path: string) {
      if (path === "/proc") return [self, "1", ...pids];
      const pid = path.split("/")[2];
      if (pid !== undefined && pids.includes(pid) && path.endsWith("/task"))
        return [pid, pid + "0"];
      return fs.list(path);
    },
    read(path: string) {
      const pid = path.split("/")[2];
      if (pid !== undefined && pids.includes(pid) && path.endsWith("/status"))
        return fs.read("/proc/" + other + "/status").replace(other, pid);
      return fs.read(path);
    },
    link(path: string) {
      if (tasks.some((dir) => path === dir + "/ns/mnt")) throw denied();
      return fs.link(path);
    },
    symlink(path: string) {
      if (path.startsWith("/proc/")) throw denied();
      return undefined;
    },
  };
}

void test(
  busy + "identical unreadable tables share their matcher and skip denied root lookups",
  () => {
    const fs = childProofFixture();
    let layerProbes = 0;
    let deniedLookups = 0;
    const reads = new Map<string, number>();
    const view = observation.linuxPaths(
      {
        ...fs,
        read(path) {
          if (path === "/proc/self/mountinfo")
            return fs.read(path) + "79 10 0:45 / /fuse rw - fuse /source rw\n";
          if (!fs.tasks.some((dir) => path === dir + "/mountinfo")) return fs.read(path);
          reads.set(path, (reads.get(path) ?? 0) + 1);
          const overlay =
            "78 77 0:44 / /view rw - overlay overlay rw,lowerdir=/shared/a:/shared/b\n";
          return (
            (path.startsWith("/proc/" + other + "/")
              ? childMount.replace("8:2", "8:3")
              : childMount) + overlay
          );
        },
        directory(path) {
          if (path === "/source") layerProbes++;
          return true;
        },
        symlink(path) {
          if (path.startsWith("/proc/") && !path.endsWith("/root/.")) deniedLookups++;
          return fs.symlink(path);
        },
      },
      undefined,
      { ...scoped, containerInspectionComplete: true },
    );
    assert.equal(view.partial, false);
    assert.equal(deniedLookups, 0);
    assert.equal(layerProbes, 3);
    assert.equal(reads.size, fs.tasks.length);
    assert.ok([...reads.values()].every((count) => count === 2));
    assert.equal(
      view.match?.(checkout).linuxProcessEvidence?.sameUidContainerVerified,
      fs.tasks.length / 2,
    );
  },
);

void test(busy + "scoped canonical lookups cache a denied host path component", () => {
  const fs = scopedFixture({ child: true });
  let probes = 0;
  const view = observation.linuxPaths(
    {
      ...fs,
      read: (path) =>
        path === "/proc/self/mountinfo"
          ? fs.read(path) +
            "78 10 0:44 / /view rw - overlay overlay rw,lowerdir=/denied/a:/denied/b\n"
          : fs.read(path),
      symlink(path) {
        if (path !== "/denied") return undefined;
        probes++;
        throw Object.assign(new Error(), { code: "EACCES" });
      },
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(view.partial, false);
  assert.equal(view.match?.(checkout).linuxProcessEvidence?.sameUidContainerVerified, 1);
  assert.equal(probes, 1);
});

void test(busy + "a readable root still resolves layers from a shared mount table", () => {
  const fs = childProofFixture();
  const readable = fs.tasks[0] + "/root";
  const resolved = new Set<string>();
  const view = observation.linuxPaths(
    {
      ...fs,
      read: (path) =>
        fs.tasks.some((dir) => path === dir + "/mountinfo")
          ? childMount + "78 77 0:44 / /view rw - overlay overlay rw,lowerdir=/alias\n"
          : fs.read(path),
      symlink(path) {
        if (!path.startsWith(readable + "/")) return fs.symlink(path);
        if (path === readable + "/.") return undefined;
        resolved.add(path);
        return path === readable + "/alias" ? "/layer" : undefined;
      },
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(view.partial, false);
  assert.deepEqual(resolved, new Set([readable + "/alias", readable + "/layer"]));
  assert.equal(
    view.match?.(checkout).linuxProcessEvidence?.sameUidContainerVerified,
    fs.tasks.length / 2,
  );
});

void test(busy + "a root becoming traversable invalidates a cached denial", () => {
  const fs = childProofFixture();
  const changing = fs.tasks[0] + "/root/.";
  let probes = 0;
  const view = observation.linuxPaths(
    {
      ...fs,
      read: (path) =>
        fs.tasks.some((dir) => path === dir + "/mountinfo") ? childMount : fs.read(path),
      symlink(path) {
        if (path === changing && ++probes % 2 === 0) return undefined;
        return fs.symlink(path);
      },
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(probes, 6);
  assert.equal(view.partial, true);
  assert.equal(view.partialReason, "changed:proof-root-changed (attempts=3/3)");
});

void test(busy + "a readable namespace and a child proof share the same task snapshot", () => {
  const fs = scopedFixture({ child: true, handle: "foreign" });
  const leader = "/proc/" + other + "/task/" + other;
  let reads = 0;
  const view = observation.linuxPaths(
    {
      ...fs,
      read(path) {
        if (path === leader + "/mountinfo") reads++;
        if (path === leader + "/maps") throw Object.assign(new Error(), { code: "EACCES" });
        return fs.read(path);
      },
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(view.partial, false);
  assert.equal(reads, 2);
  assert.equal(view.match?.(checkout).linuxProcessEvidence?.sameUidContainerVerified, 1);
});

void test(busy + "a duplicate thread table changing mid-scan still invalidates the proof", () => {
  const fs = childProofFixture();
  const changing = fs.tasks.at(-1) + "/mountinfo";
  let reads = 0;
  const view = observation.linuxPaths(
    {
      ...fs,
      read(path) {
        if (path === changing && ++reads % 2 === 0) return hostRoot;
        if (fs.tasks.some((dir) => path === dir + "/mountinfo")) return childMount;
        return fs.read(path);
      },
    },
    undefined,
    { ...scoped, containerInspectionComplete: true },
  );
  assert.equal(reads, 6);
  assert.equal(view.partial, true);
  assert.equal(view.partialReason, "changed:proof-mountinfo-changed (attempts=3/3)");
});

void test(
  busy + "child PID proof requires a responding container runtime",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "proc-"));
    const socket = join(root, "docker.sock");
    let status = 200;
    const server = createServer((_req, res) => res.writeHead(status).end("[]"));
    t.after(() => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(socket);
    await once(server, "listening");
    const fs = scopedFixture({ child: true });
    for (const sockets of [[], [join(root, "absent.sock")], [socket], [socket]]) {
      const scan = await observation.scanBatch(
        [root],
        undefined,
        0,
        [],
        sockets,
        (_fs, inspector, options) => observation.linuxPaths(fs, inspector, options),
        [],
        "same-uid-visible",
      );
      const result = observation
        .restoreScan([root], JSON.parse(JSON.stringify(scan)) as typeof scan)
        .match?.(root);
      const verified = sockets[0] === socket && status === 200;
      assert.ok(result?.linuxProcessEvidence);
      assert.equal(result.uncertain === undefined, verified);
      assert.equal(result.linuxProcessEvidence.sameUidContainerVerified, Number(verified));
      assert.equal(result.linuxProcessEvidence.sameUidDenied, Number(!verified));
      if (verified) status = 500;
    }
  },
);
// Recorded lsof -F0pn field boundaries, with fixture paths.
const lsof = "p2149\0\nn/\0\nn/checkout/sub\0\nn/checkout/open\0\n";
for (const missing of [true, false])
  void test(busy + "macOS " + (missing ? "silently omitted PID" : "recorded lsof fields"), () => {
    const result = observation.macPaths((argv) =>
      argv[0] === "/bin/ps"
        ? {
            pid: 2999,
            output:
              "  2149\n " +
              self +
              "\n2999\n" +
              (missing ? (self === "3000" ? "3002\n" : "3000\n") : ""),
          }
        : { pid: 3001, output: lsof },
    );
    assert.deepEqual(result.paths, ["/", "/checkout/sub", "/checkout/open"]);
    assert.equal(result.complete, !missing);
  });

for (const [name, info] of [
  ["stacked procfs", "52 43 0:25 / /proc rw - proc proc rw\n53 43 0:25 / /proc rw - proc proc rw"],
  ["wrong mount type", "52 43 0:25 / /proc rw - tmpfs tmpfs rw"],
] as const)
  void test(busy + name, () => {
    const fs = fixture();
    assert.equal(
      observation.linuxPaths({
        ...fs,
        read: (path) => (path.endsWith("mountinfo") ? info : fs.read(path)),
      }).complete,
      false,
    );
  });
void test(busy + "macOS reports permission denied", () => {
  assert.equal(
    observation.macPaths((argv) => ({
      pid: 2999,
      output: argv[0] === "/bin/ps" ? "2149\n" : lsof + "n/hidden (Permission denied)\0\n",
    })).complete,
    false,
  );
});

void test(busy + "re-entry closes inherited descriptors before parsing the scan", () => {
  const closed: number[] = [];
  assert.throws(
    () =>
      observation.writeProcessScan(["{"], {
        list: () => ["2", "3"],
        flags: () => "flags:\t01\n",
        close: (fd: number) => closed.push(fd),
      }),
    SyntaxError,
  );
  assert.deepEqual(closed, [3]);
});

void test(busy + "writeProcessScan rejects mismatched --mounts admin count (F4)", () => {
  assert.throws(
    () =>
      observation.writeProcessScan([
        "null",
        "--mounts",
        JSON.stringify([["/admin-only-one"], []]),
        "/target-one",
        "/target-two",
      ]),
    SyntaxError,
  );
});

void test(busy + "restoreScan preserves partialReason across JSON serialization", () => {
  const payload = JSON.parse(
    JSON.stringify({
      paths: [],
      complete: false,
      partial: true,
      partialReason: "changed:mountinfo-snapshot-changed (attempts=3/3)",
      matches: [{ active: false, exposed: false }],
    }),
  ) as Parameters<typeof observation.restoreScan>[1];
  const restored = observation.restoreScan(["/checkout"], payload);
  assert.equal(restored.partial, true);
  assert.equal(restored.partialReason, "changed:mountinfo-snapshot-changed (attempts=3/3)");
  assert.deepEqual(restored.match?.("/checkout"), { active: false, exposed: false });
});

// --- tools-v0.22.1 Red->Green Matrix (T1-T3, T8, T9) ---

void test(
  busy + "T1: processScanBudgetMs scaling, bounds, countProcEntries, and deadlineMs clamping",
  async () => {
    assert.equal(observation.minProcessScanBudgetMs, 3000);
    assert.equal(observation.maxProcessScanBudgetMs, 10_000);
    assert.equal(observation.processScanBudgetMs(0, 0), 3000);
    assert.equal(observation.processScanBudgetMs(0, 1), 3001);
    assert.equal(observation.processScanBudgetMs(100, 2), 3301);
    assert.equal(observation.processScanBudgetMs(1200, 1), 6601);
    assert.equal(observation.processScanBudgetMs(1200, 1073), 7137);
    assert.equal(observation.processScanBudgetMs(5000, 5000), 10_000);
    assert.equal(observation.processScanBudgetMs(Number.NaN, -5), 3000);
    assert.equal(observation.processScanBudgetMs(Number.POSITIVE_INFINITY, 1), 3001);

    assert.equal(
      observation.countProcEntries(() => ["1", "42", "self", "cpuinfo", "1234", "12a"]),
      3,
    );
    assert.equal(
      observation.countProcEntries(() => {
        throw new Error("unreadable");
      }),
      0,
    );

    // Already-expired deadlineMs returns immediate timeout diagnostic without spawning.
    let now = 5000;
    const expired = await observation.processObservation(
      undefined,
      undefined,
      "none",
      [],
      "strict",
      5000,
      () => now,
    )([{ target: "/tmp" }]);
    assert.equal(expired.complete, false);
    assert.match(
      expired.failure ?? "",
      /^Process scan exceeded 0 ms \(elapsed=0ms, procs=\d+, targets=1\)$/u,
    );

    now = 5001;
    const past = await observation.processObservation(
      undefined,
      undefined,
      "none",
      [],
      "strict",
      5000,
      () => now,
    )([{ target: "/tmp" }, { target: "/var" }]);
    assert.equal(past.complete, false);
    assert.match(
      past.failure ?? "",
      /^Process scan exceeded 0 ms \(elapsed=0ms, procs=\d+, targets=2\)$/u,
    );
  },
);

void test(
  busy + "writeProcessScan --stdin validates payloads and closes inherited descriptors",
  () => {
    const closed: number[] = [];
    assert.throws(
      () =>
        observation.writeProcessScan(
          ["--stdin"],
          {
            list: () => ["2", "3"],
            flags: () => "flags:\t01\n",
            close: (fd: number) => closed.push(fd),
          },
          () => "{",
        ),
      SyntaxError,
    );
    assert.deepEqual(closed, [3]);

    for (const [args, stdin] of [
      [["--stdin", "extra"], JSON.stringify({ targets: ["/tmp"] })],
      [["--stdin"], "[]"],
      [["--stdin"], JSON.stringify({ targets: ["relative"] })],
      [["--stdin"], JSON.stringify({ targets: ["/bad\0path"] })],
      [["--stdin"], JSON.stringify({ targets: ["/a", "/b"], admins: ["/only-one"] })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], admins: ["/bad\0admin"] })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], sockets: ["/bad\0sock"] })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], allow: ["ok\0bad"] })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], visibility: "bogus" })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], retryBudgetMs: -1 })],
      [["--stdin"], JSON.stringify({ targets: ["/a"], unknownField: 1 })],
    ] as const) {
      assert.throws(
        () => observation.writeProcessScan([...args], undefined, () => stdin),
        SyntaxError,
        stdin,
      );
    }

    // F1: stdin payload exceeding 16 MiB must be rejected.
    const oversized = '{"targets":["/' + "a".repeat(16 * 1024 * 1024) + '"]}';
    assert.ok(Buffer.byteLength(oversized, "utf8") > 16 * 1024 * 1024);
    assert.throws(
      () => observation.writeProcessScan(["--stdin"], undefined, () => oversized),
      SyntaxError,
      "oversized >16 MiB stdin",
    );
  },
);

void test(
  busy + "T2: large fleet payload exceeding 131,072 B succeeds cleanly via stdin IPC",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "scan-large-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pad = "w".repeat(60);
    const candidates: { target: string; admin: string }[] = [{ target: root, admin: root }];
    for (let i = 1; i < 1500; i++) {
      const target = join(root, pad + "-" + String(i));
      const admin = join(root, "admin-" + pad + "-" + String(i));
      candidates.push({ target, admin });
    }
    const approxBytes = Buffer.byteLength(JSON.stringify(candidates));
    assert.ok(approxBytes > 131_072, "expected payload > 131,072 B, got " + String(approxBytes));
    const view = await observation.processObservation(
      undefined,
      undefined,
      "none",
      [],
      "same-uid-visible",
    )(candidates);
    assert.equal(view.failure, undefined, view.failure);
    assert.equal(typeof view.match, "function");
    const real = view.match?.(root);
    assert.ok(real);
    assert.equal(real.active, false);
    const last = candidates[candidates.length - 1];
    assert.ok(last);
    const tail = view.match?.(last.target);
    assert.ok(tail);
    assert.equal(tail.active, false);
  },
);

void test(
  busy + "T3: diagnostic separation distinguishes timeout, failure, and stalled witness",
  { skip: process.platform !== "linux" },
  async () => {
    const timedOut = await observation.processObservation(
      undefined,
      undefined,
      "none",
      [],
      "same-uid-visible",
      1005,
      () => 1000,
    )([{ target: "/tmp" }]);
    assert.equal(timedOut.complete, false);
    assert.match(
      timedOut.failure ?? "",
      /^Process scan exceeded 5 ms \(elapsed=\d+ms, procs=\d+, targets=1\)$/u,
    );

    const bad = await observation.processObservation(
      undefined,
      undefined,
      "none",
    )([{ target: "/invalid\0argument" }]);
    assert.equal(bad.complete, false);
    assert.match(
      bad.failure ?? "",
      /^Process scan failed \(elapsed=\d+ms, budget=\d+ms, procs=\d+, targets=1\)$/u,
    );

    const witnessBlocked = await observation.processObservation(
      undefined,
      {
        wrapHelper: () =>
          Promise.reject(
            new StalledWitnessError(procWitnessScope, "/tmp/witness", "fuser -v /tmp/witness"),
          ),
      } as never,
      "none",
    )([{ target: "/tmp" }]);
    assert.equal(witnessBlocked.complete, false);
    assert.match(
      witnessBlocked.failure ?? "",
      /^Process scan blocked by stalled witness \(elapsed=\d+ms, budget=\d+ms, procs=\d+, targets=1\)$/u,
    );
    assert.ok(!(witnessBlocked.failure ?? "").includes("/tmp/witness"));
    assert.ok(!(witnessBlocked.failure ?? "").includes("fuser"));

    const resultBlocked = await observation.processObservation(
      undefined,
      {
        wrapHelper: () =>
          Promise.resolve({
            ok: false,
            kind: "blocked",
            scope: procWitnessScope,
            diagnostic: "fuser -v /tmp/witness-result",
          }),
      } as never,
      "none",
    )([{ target: "/tmp" }]);
    assert.equal(resultBlocked.complete, false);
    assert.match(
      resultBlocked.failure ?? "",
      /^Process scan blocked by stalled witness \(elapsed=\d+ms, budget=\d+ms, procs=\d+, targets=1\)$/u,
    );
    assert.ok(!(resultBlocked.failure ?? "").includes("/tmp/witness-result"));
    assert.ok(!(resultBlocked.failure ?? "").includes("fuser"));
  },
);

void test(
  busy +
    "F2: effectiveBudgetMs is recomputed after wrapHelper (0 spawns when expired, narrowed on partial advance)",
  { skip: process.platform !== "linux" },
  async () => {
    // Clock advances past deadlineMs during wrapHelper -> 0 child spawns and immediate exceeded diagnostic.
    let now = 1000;
    const expiredDuringWrap = await observation.processObservation(
      undefined,
      {
        wrapHelper: async (_scope: string, run: () => Promise<unknown>) => {
          now += 5000;
          return run();
        },
      } as never,
      "none",
      [],
      "strict",
      1500,
      () => now,
    )([{ target: "/invalid\0argument" }]);
    assert.equal(expiredDuringWrap.complete, false);
    assert.match(
      expiredDuringWrap.failure ?? "",
      /^Process scan exceeded 0 ms \(elapsed=5000ms, procs=\d+, targets=1\)$/u,
    );

    // Partial advance during wrapHelper narrows both effectiveBudgetMs and retryBudgetMs.
    assert.deepEqual(observation.resolveScanBudget(6000, 1500, 1000), {
      effectiveBudgetMs: 500,
      retryBudgetMs: 300,
    });
    assert.deepEqual(observation.resolveScanBudget(6000, 1500, 1300), {
      effectiveBudgetMs: 200,
      retryBudgetMs: 120,
    });
    assert.equal(observation.resolveScanBudget(6000, 1500, 1500), undefined);
    assert.equal(observation.resolveScanBudget(6000, 1500, 1499.6), undefined);

    let partialNow = 1000;
    const narrowedDuringWrap = await observation.processObservation(
      undefined,
      {
        wrapHelper: async (_scope: string, run: () => Promise<unknown>) => {
          partialNow += 1500;
          return run();
        },
      } as never,
      "none",
      [],
      "strict",
      4000,
      () => partialNow,
    )([{ target: "/invalid\0argument" }]);
    assert.equal(narrowedDuringWrap.complete, false);
    assert.match(
      narrowedDuringWrap.failure ?? "",
      /^(?:Process scan failed \(elapsed=\d+ms, budget=1500ms|Process scan exceeded 1500 ms \(elapsed=\d+ms), procs=\d+, targets=1\)$/u,
    );

    // Round 2 F2: clock advancing past deadlineMs during stdin JSON serialization -> 0 spawns & immediate exceeded.
    let serNow = 1000;
    let wrapCalls = 0;
    const slowRule = {
      source: "/src",
      destination: "/dst",
      readOnly: true as const,
      get image(): string {
        serNow += 5000;
        return "fixture/img";
      },
    };
    const expiredDuringSerialize = await observation.processObservation(
      undefined,
      {
        wrapHelper: async (_scope: string, run: () => Promise<unknown>) => {
          wrapCalls++;
          return run();
        },
      } as never,
      "none",
      [slowRule],
      "strict",
      1500,
      () => serNow,
    )([{ target: "/invalid\0argument" }]);
    assert.equal(expiredDuringSerialize.complete, false);
    assert.equal(wrapCalls, 0);
    assert.match(
      expiredDuringSerialize.failure ?? "",
      /^Process scan exceeded 0 ms \(elapsed=5000ms, procs=\d+, targets=1\)$/u,
    );

    // Verify pre-serialized stdin buffer appends narrowed retryBudgetMs with valid UTF-8 JSON.
    const prepared = observation.prepareScanRequestBuffer({
      allow: null,
      admins: [null],
      sockets: [],
      rules: [],
      visibility: "same-uid-visible",
      targets: ["/tmp/café-worktree"],
    });
    const budgetBefore = observation.resolveScanBudget(6000, 3000, 1000);
    const budgetAfter = observation.resolveScanBudget(6000, 3000, 1800);
    assert.deepEqual(budgetBefore, { effectiveBudgetMs: 2000, retryBudgetMs: 1200 });
    assert.deepEqual(budgetAfter, { effectiveBudgetMs: 1200, retryBudgetMs: 720 });
    const finalized = observation.finalizeScanRequestBuffer(prepared, budgetAfter.retryBudgetMs);
    assert.deepEqual(JSON.parse(finalized.toString("utf8")), {
      allow: null,
      admins: [null],
      sockets: [],
      rules: [],
      visibility: "same-uid-visible",
      targets: ["/tmp/café-worktree"],
      retryBudgetMs: 720,
    });

    // Round 2 F2: partial clock advance during serialization narrows effectiveBudgetMs from 2000 ms to 1200 ms.
    let partialSerNow = 1000;
    const partialRule = {
      source: "/src",
      destination: "/dst",
      readOnly: true as const,
      get image(): string {
        partialSerNow += 800;
        return "fixture/img";
      },
    };
    const narrowedDuringSerialize = await observation.processObservation(
      undefined,
      undefined,
      "none",
      [partialRule],
      "strict",
      3000,
      () => partialSerNow,
    )([{ target: "/invalid\0argument" }]);
    assert.equal(narrowedDuringSerialize.complete, false);
    assert.match(
      narrowedDuringSerialize.failure ?? "",
      /^(?:Process scan failed \(elapsed=\d+ms, budget=1200ms|Process scan exceeded 1200 ms \(elapsed=\d+ms), procs=\d+, targets=1\)$/u,
    );
  },
);

void test(
  busy +
    "T8 (adversarial): tight deadlineMs kills stalled helper, trips stall witness, and fails closed",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = mkdtempSync(join(lockFixtureRoot(), "scan-timeout-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const witness = createLinuxStallWitness({ witnessDir: root });
    const now = performance.now();
    const provider = createLinuxProcessMountProvider({
      witness,
      containersConfig: "none",
    });
    const firstRun = await provider.scanBatchWithSnapshot([{ target: root }], undefined, {
      deadlineMs: now + 15,
      containersConfig: "none",
      processVisibility: "same-uid-visible",
    });
    assert.equal(firstRun.view.complete, false);
    assert.match(
      firstRun.view.failure ?? "",
      /^Process scan exceeded \d+ ms \(elapsed=\d+ms, procs=\d+, targets=1\)$/u,
    );
    const gateResult = await checkoutProcessGate.check(
      {
        entry: { path: root },
        target: root,
        options: {},
        processes: () => Promise.resolve(firstRun.view),
      } as never,
      { candidates: [{ target: root } as never] },
    );
    assert.ok(gateResult);
    assert.equal(gateResult.reason, "unknown-checkout-process");
    assert.match(
      gateResult.next,
      /# Process scan exceeded \d+ ms \(elapsed=\d+ms, procs=\d+, targets=1\)/u,
    );
  },
);

void test(
  busy + "T9: retire-run forwards partialReason through same-uid-visible view wrapper",
  { skip: process.platform !== "linux" },
  async (t) => {
    const fx = makeFixture(t);
    const { target } = fx.addDetached("wt-partial-reason");
    const config = join(fx.configDir, "worktree.json");
    writeFileSync(config, JSON.stringify({ linuxProcessVisibility: "same-uid-visible" }), {
      mode: 0o600,
    });
    const idle = idleProcessMount();
    const processMount = {
      ...idle,
      async scanBatchWithSnapshot(
        ...args: Parameters<typeof idle.scanBatchWithSnapshot>
      ): ReturnType<typeof idle.scanBatchWithSnapshot> {
        const scan = await idle.scanBatchWithSnapshot(...args);
        return {
          ...scan,
          view: {
            ...scan.view,
            complete: false,
            partial: true,
            partialReason: "changed:task-exiting (attempts=3/3)",
            match: () => ({
              active: false,
              exposed: false,
              linuxProcessEvidence: {
                visibility: "same-uid-visible" as const,
                sameUid: 1,
                sameUidAllowlisted: 0,
                sameUidContainerVerified: 0,
                sameUidDenied: 0,
                otherUidSkipped: 1,
                foreignNamespaces: 0,
              },
            }),
          },
        };
      },
    };
    const row = first(
      (
        await retire(
          fx.baseFlags([
            "--path",
            target,
            "--user-config",
            config,
            "--process-visibility",
            "same-uid-visible",
          ]),
          true,
          fx.env,
          fx.baseOverrides({ processMount }),
        )
      ).rows,
    );
    assert.equal(row.reason, "unknown-checkout-process");
    assert.ok(
      row.next.includes(" # changed:task-exiting (attempts=3/3)"),
      "expected forwarded partialReason in row.next, got: " + row.next,
    );
  },
);
