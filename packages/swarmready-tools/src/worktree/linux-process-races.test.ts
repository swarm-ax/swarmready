import assert from "node:assert/strict";
import { test } from "node:test";

import { executeManualEvidenceDiscard } from "./discard.ts";
import { gate as checkoutProcessGate } from "./gates/checkout-process.ts";
import { withGitSelection } from "./git-program.ts";
import { linuxPaths } from "./linux-process.ts";
import { parseMounts } from "./mounts.ts";
import { restoreScan, scanBatch, type View } from "./observation.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { sealCandidate } from "./seal.ts";

const self = String(process.pid);
const [other, peer] =
  self === "4100" ? ["4101", "4102"] : self === "4101" ? ["4100", "4102"] : ["4100", "4101"];
const selfUid = String(process.getuid?.() ?? 1000);
const otherUid = String((process.getuid?.() ?? 1000) + 1);
const target = "/ck/wt";
const rootMount = "10 1 8:1 / / rw - ext4 /dev/sda1 rw\n";
const procMount = "52 10 0:25 / /proc rw,nosuid - proc proc rw\n";
const foreignBind = rootMount + "20 10 8:1 /ck/wt /mnt/wt rw - ext4 /dev/sda1 rw\n";
const scoped = { visibility: "same-uid-visible" } as const;

function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

function statLine(
  pid: string,
  state = "S",
  threads = 1,
  start = "100",
  comm = "w",
  flags = 0,
): string {
  return (
    pid +
    " (" +
    comm +
    ") " +
    state +
    " 1 1 1 0 -1 " +
    String(flags) +
    " 0 0 0 0 0 0 0 0 20 0 " +
    String(threads) +
    " 0 " +
    start +
    " 0 0\n"
  );
}

type MockProc = NonNullable<Parameters<typeof linuxPaths>[0]>;

function baseProc(overrides: Partial<MockProc> = {}): MockProc {
  const base: MockProc = {
    list(path) {
      if (path === "/proc") return ["1", self, other];
      if (path.endsWith("/task")) return [path.split("/")[2] ?? ""];
      return [];
    },
    read(path) {
      if (path === "/proc/self/mountinfo") return rootMount + procMount;
      if (path === "/proc/self/status")
        return "Name:\tnode\nUid:\t" + selfUid + "\nNSpid:\t" + self + "\n";
      if (path === "/proc/1/status")
        return "Name:\tinit\nUid:\t" + otherUid + "\t" + otherUid + "\nNSpid:\t1\n";
      if (path.endsWith("/status"))
        return "Name:\tw\nUid:\t" + selfUid + "\t" + selfUid + "\nNSpid:\t" + other + "\n";
      if (path.endsWith("/stat")) return statLine(other, "S", 1, "100");
      if (path.endsWith("/mountinfo")) return rootMount;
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
  };
  return { ...base, ...overrides };
}

// --- Red -> Green Matrix (R1-R8) ---

void test("R1: strict ignores unrelated exiting thread between /task and /stat without retrying", () => {
  const dir = "/proc/" + other;
  let scans = 0;
  const base = baseProc();
  const view = linuxPaths({
    ...base,
    list(path) {
      if (path === "/proc") {
        scans++;
        return ["1", self, other];
      }
      if (path === dir + "/task") return [other, "9999"];
      return base.list(path);
    },
    read(path) {
      if (path === dir + "/task/9999/stat") return fail("ENOENT");
      return base.read(path);
    },
  });
  const m = view.match?.(target);
  assert.ok(m);
  assert.equal(view.partial, false);
  assert.equal(scans, 1);
  assert.equal(m.active, false);
  assert.equal(m.uncertain, undefined);
});

void test("R2: strict treats single-threaded zombie (Z, num_threads=1) before Loop 3 as exited", () => {
  const taskDir = "/proc/" + other + "/task/" + other;
  let scans = 0;
  let zombified = false;
  const base = baseProc();
  const view = linuxPaths({
    ...base,
    list(path) {
      if (path === "/proc") {
        scans++;
        zombified = false;
      }
      return base.list(path);
    },
    read(path) {
      if (path === taskDir + "/maps") {
        zombified = true;
        return "";
      }
      if (path === taskDir + "/stat") return statLine(other, zombified ? "Z" : "S", 1, "100");
      return base.read(path);
    },
    link(path) {
      if (path === taskDir + "/ns/mnt" && zombified) return fail("ENOENT");
      return base.link(path);
    },
  });
  assert.equal(view.partial, false);
  assert.equal(scans, 1);
  assert.equal(view.match?.(target).active, false);
});

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test("R3: single-threaded zombie /fd EACCES + ns/mnt ENOENT is harmless in " + mode, () => {
    const taskDir = "/proc/" + other + "/task/" + other;
    let scans = 0;
    let zombified = false;
    const base = baseProc();
    const view = linuxPaths(
      {
        ...base,
        list(path) {
          if (path === "/proc") {
            scans++;
            zombified = false;
          }
          if (path === taskDir + "/fd") {
            zombified = true;
            return fail("EACCES");
          }
          return base.list(path);
        },
        read(path) {
          if (path === taskDir + "/stat" || path === "/proc/" + other + "/stat")
            return statLine(other, zombified ? "Z" : "S", 1, "100");
          return base.read(path);
        },
        link(path) {
          if (path === taskDir + "/ns/mnt" && zombified) return fail("ENOENT");
          return base.link(path);
        },
      },
      undefined,
      mode === "strict" ? {} : scoped,
    );
    const m = view.match?.(target);
    assert.ok(m);
    assert.equal(view.partial, false);
    assert.equal(scans, 1);
    assert.equal(m.uncertain, undefined);
    if (mode === "same-uid-visible") assert.equal(m.linuxProcessEvidence?.sameUidDenied, 0);
  });
}

for (const timing of ["before-permission", "before-ns"] as const) {
  void test("R4: denied process exiting ENOENT mid-failure (" + timing + ") is harmless", () => {
    const procDir = "/proc/" + other;
    const taskDir = procDir + "/task/" + other;
    let scans = 0;
    let deniedSeen = false;
    let nsFailed = false;
    const exited = () => (timing === "before-permission" ? deniedSeen : nsFailed);
    const base = baseProc();
    const view = linuxPaths({
      ...base,
      list(path) {
        if (path === "/proc") {
          scans++;
          deniedSeen = false;
          nsFailed = false;
        }
        if (path === procDir + "/task" && exited()) return fail("ENOENT");
        return base.list(path);
      },
      read(path) {
        if ((path === taskDir + "/stat" || path === procDir + "/stat") && exited())
          return fail("ENOENT");
        if (path === taskDir + "/status" && exited()) return fail("ENOENT");
        return base.read(path);
      },
      link(path) {
        if (path === taskDir + "/root") {
          deniedSeen = true;
          return fail("EACCES");
        }
        if (path === taskDir + "/ns/mnt" && deniedSeen) {
          nsFailed = true;
          return fail("ENOENT");
        }
        return base.link(path);
      },
    });
    const m = view.match?.(target);
    assert.ok(m);
    assert.equal(view.partial, false);
    assert.equal(view.partialReason, undefined);
    assert.equal(scans, 1);
    assert.equal(m.uncertain, undefined);
  });
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "R5: FD close-reuse-close across inspect attempts settles when fd link is gone (" + mode + ")",
    () => {
      const taskDir = "/proc/" + other + "/task/" + other;
      const fdLink = taskDir + "/fd/5";
      let linkCalls = 0;
      const base = baseProc();
      const view = linuxPaths(
        {
          ...base,
          list(path) {
            if (path === taskDir + "/fd") return ["5"];
            return base.list(path);
          },
          link(path) {
            if (path === fdLink) {
              linkCalls++;
              if (linkCalls === 1) return target + "/open";
              if (linkCalls === 2) return "/tmp/reused";
              return fail("ENOENT");
            }
            return base.link(path);
          },
          stat(path) {
            if (path === fdLink) return fail("ENOENT");
            return base.stat(path);
          },
        },
        undefined,
        mode === "strict" ? {} : scoped,
      );
      const m = view.match?.(target);
      assert.ok(m);
      assert.equal(view.partial, false);
      assert.ok(view.paths.includes(target + "/open"));
      assert.equal(m.active, true);
    },
  );
}

for (const errCode of ["ENOENT", "EINVAL"] as const) {
  void test(
    "R6: foreign mount-ns reader exiting (" + errCode + ") before mountinfo retries and recovers",
    () => {
      const taskDir = "/proc/" + other + "/task/" + other;
      let scans = 0;
      const base = baseProc();
      const view = linuxPaths({
        ...base,
        list(path) {
          if (path === "/proc") {
            scans++;
            return scans === 1 ? ["1", self, other] : ["1", self];
          }
          return base.list(path);
        },
        read(path) {
          if (path === taskDir + "/mountinfo") return fail(errCode);
          return base.read(path);
        },
        link(path) {
          if (path === taskDir + "/ns/mnt") return "mnt:[2]";
          return base.link(path);
        },
      });
      assert.equal(scans, 2);
      assert.equal(view.partial, false);
    },
  );
}

void test("R7: two transient mountinfo edits recover on third scan attempt", () => {
  let scans = 0;
  let readsInScan = 0;
  const base = baseProc();
  const view = linuxPaths({
    ...base,
    list(path) {
      if (path === "/proc") {
        scans++;
        readsInScan = 0;
      }
      return base.list(path);
    },
    read(path) {
      if (path === "/proc/self/mountinfo") {
        readsInScan++;
        const suffix =
          scans < 3 && readsInScan === 2 ? "80 10 0:90 / /other rw - tmpfs tmpfs rw\n" : "";
        return rootMount + procMount + suffix;
      }
      return base.read(path);
    },
  });
  assert.equal(scans, 3);
  assert.equal(view.partial, false);
});

void test("R8: partialReason formats and propagates through scanBatch/restoreScan, checkout-process gate, seal 6.0b, and discard", async () => {
  // 1. Live scanner formats changed:<tag> (attempts=3/3) and incomplete:<tag>.
  let mountReads = 0;
  const base = baseProc();
  const changedView = linuxPaths({
    ...base,
    read(path) {
      if (path === "/proc/self/mountinfo") {
        mountReads++;
        return (
          rootMount +
          procMount +
          "80 10 0:90 / /other" +
          String(mountReads) +
          " rw - tmpfs tmpfs rw\n"
        );
      }
      return base.read(path);
    },
  });
  assert.equal(changedView.partial, true);
  assert.equal(changedView.partialReason, "changed:mountinfo-snapshot-changed (attempts=3/3)");

  const incompleteView = linuxPaths({
    ...base,
    read(path) {
      if (path === "/proc/self/mountinfo")
        return rootMount + "52 10 0:25 / /proc rw,nosuid - proc proc rw,hidepid=2\n";
      return base.read(path);
    },
  });
  assert.equal(incompleteView.partial, true);
  assert.equal(incompleteView.partialReason, "incomplete:procfs-incomplete");

  // 2. scanBatch -> JSON round-trip -> restoreScan preserves partialReason.
  const scan = await scanBatch([target], undefined, 0, [], [], () => changedView);
  const restored = restoreScan([target], JSON.parse(JSON.stringify(scan)) as typeof scan);
  assert.equal(restored.partial, true);
  assert.equal(restored.partialReason, "changed:mountinfo-snapshot-changed (attempts=3/3)");

  // 3. checkout-process gate emits # <partialReason> for both match and fallback paths.
  const matchedGate = await checkoutProcessGate.check(
    {
      entry: { path: target },
      target,
      options: {},
      processes: () =>
        Promise.resolve({
          paths: [],
          complete: false,
          partial: true,
          partialReason: "changed:mountinfo-snapshot-changed (attempts=3/3)",
          match: () => ({ active: false, exposed: false }),
        }),
    } as never,
    { candidates: [{ target } as never] },
  );
  assert.ok(matchedGate);
  assert.equal(matchedGate.reason, "unknown-checkout-process");
  assert.ok(
    matchedGate.next.includes(" # changed:mountinfo-snapshot-changed (attempts=3/3)"),
    matchedGate.next,
  );

  const fallbackGate = await checkoutProcessGate.check(
    {
      entry: { path: target },
      target,
      options: {},
      processes: () =>
        Promise.resolve({
          paths: [],
          complete: false,
          partial: true,
          partialReason: "incomplete:scan-exception",
        }),
    } as never,
    { candidates: [{ target } as never] },
  );
  assert.ok(fallbackGate);
  assert.equal(fallbackGate.reason, "unknown-checkout-process");
  assert.ok(fallbackGate.next.includes(" # incomplete:scan-exception"), fallbackGate.next);

  // 4. sealCandidate Step 6.0b emits # <partialReason> and preserves m.uncertain.
  const mountinfo = rootMount + procMount;
  const baselineTable = parseMounts(mountinfo);
  const runSeal60b = (view: View) =>
    withGitSelection(() =>
      sealCandidate({
        candidateIndex: 1,
        repo: "/ck/repo",
        common: "/ck/repo/.git",
        candidate: {
          entry: { path: target, head: "0".repeat(40), branch: "b", bare: false, detached: false },
          target,
          admin: "/ck/repo/.git/worktrees/wt",
          decision: { verdict: "pass", reasons: [] },
        } as never,
        pins: {
          target: { dev: "1", ino: "1", birthtimeNs: "1" },
          gitFile: { dev: "1", ino: "2", birthtimeNs: "1" },
          admin: { dev: "1", ino: "3", birthtimeNs: "1" },
        },
        baselineMountTable: baselineTable,
        processScanObservedAt: 0,
        peerGitBaseline: { entries: new Map() } as never,
        releasedAt: 0,
        admission: { verifyHeld: () => Promise.resolve(true) } as never,
        hold: {} as never,
        processMount: createLinuxProcessMountProvider({
          readMountinfo: () => mountinfo,
          processSource: () => view,
        }),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );

  const sealChanged = await runSeal60b({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "changed:task-ns-changed (attempts=3/3)",
    match: () => ({ active: false, exposed: false }),
  });
  assert.equal(sealChanged.ok, false);
  assert.equal(sealChanged.reason, "unknown-checkout-process");
  assert.ok(
    sealChanged.next.includes(" # changed:task-ns-changed (attempts=3/3)"),
    sealChanged.next,
  );

  const sealUncertain = await runSeal60b({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "changed:task-ns-changed (attempts=3/3)",
    match: () => ({ active: false, exposed: false, uncertain: "secret-daemon" }),
  });
  assert.equal(sealUncertain.ok, false);
  assert.equal(sealUncertain.reason, "unknown-checkout-process");
  assert.ok(sealUncertain.next.endsWith(" # uncertain"), sealUncertain.next);
  assert.ok(!sealUncertain.next.includes("secret-daemon"), sealUncertain.next);

  const sealUncertainPath = await runSeal60b({
    paths: [],
    complete: false,
    partial: false,
    match: () => ({ active: false, exposed: true, uncertain: "/secret/path" }),
  });
  assert.equal(sealUncertainPath.ok, false);
  assert.equal(sealUncertainPath.reason, "unknown-checkout-process");
  assert.ok(sealUncertainPath.next.endsWith(" # uncertain:mount-exposure"), sealUncertainPath.next);
  assert.ok(!sealUncertainPath.next.includes("/secret/path"), sealUncertainPath.next);

  const sealFallback = await runSeal60b({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "incomplete:procfs-incomplete",
  });
  assert.equal(sealFallback.ok, false);
  assert.equal(sealFallback.reason, "unknown-checkout-process");
  assert.ok(sealFallback.next.includes(" # incomplete:procfs-incomplete"), sealFallback.next);

  // 5. executeManualEvidenceDiscard emits # <partialReason> and preserves match.uncertain.
  const runDiscardPrecheck = (view: View) =>
    executeManualEvidenceDiscard({
      common: "/ck/repo/.git",
      target,
      admin: "/ck/repo/.git/worktrees/wt",
      pins: {
        target: { dev: "1", ino: "1", birthtimeNs: "1" },
        gitFile: { dev: "1", ino: "2", birthtimeNs: "1" },
        admin: { dev: "1", ino: "3", birthtimeNs: "1" },
      },
      relPath: "artifacts/trace.bin",
      expectedSha256: "a".repeat(64),
      mode: "explicit",
      apply: true,
      admission: { verifyHeld: () => Promise.resolve(true) } as never,
      hold: {} as never,
      processMount: createLinuxProcessMountProvider({
        readMountinfo: () => mountinfo,
        processSource: () => view,
      }),
      quarantineDir: "/ck/quarantine",
      exportCommand: "E",
      recoveryCommand: "H",
      retryCommand: "R",
    });

  const discardChanged = await runDiscardPrecheck({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "changed:mountinfo-snapshot-changed (attempts=3/3)",
    match: () => ({ active: false, exposed: false }),
  });
  assert.equal(discardChanged.ok, false);
  assert.equal(discardChanged.reason, "unknown-checkout-process");
  assert.ok(
    discardChanged.next.includes(" # changed:mountinfo-snapshot-changed (attempts=3/3)"),
    discardChanged.next,
  );

  const discardUncertain = await runDiscardPrecheck({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "changed:mountinfo-snapshot-changed (attempts=3/3)",
    match: () => ({ active: false, exposed: false, uncertain: "unreadable same-UID process" }),
  });
  assert.equal(discardUncertain.ok, false);
  assert.equal(discardUncertain.reason, "unknown-checkout-process");
  assert.ok(
    discardUncertain.next.endsWith(" # uncertain:unreadable-same-uid-process"),
    discardUncertain.next,
  );

  const discardUncertainError = await runDiscardPrecheck({
    paths: [],
    complete: false,
    partial: false,
    match: () => ({ active: false, exposed: true, uncertain: "EACCES: /run/secret.sock" }),
  });
  assert.equal(discardUncertainError.ok, false);
  assert.equal(discardUncertainError.reason, "unknown-checkout-process");
  assert.ok(
    discardUncertainError.next.endsWith(" # uncertain:mount-exposure"),
    discardUncertainError.next,
  );
  assert.ok(!discardUncertainError.next.includes("/run/secret.sock"), discardUncertainError.next);

  const discardUncertainName = await runDiscardPrecheck({
    paths: [],
    complete: false,
    partial: false,
    match: () => ({ active: false, exposed: false, uncertain: "secret-daemon" }),
  });
  assert.equal(discardUncertainName.ok, false);
  assert.equal(discardUncertainName.reason, "unknown-checkout-process");
  assert.ok(discardUncertainName.next.endsWith(" # uncertain"), discardUncertainName.next);
  assert.ok(!discardUncertainName.next.includes("secret-daemon"), discardUncertainName.next);

  const discardFallback = await runDiscardPrecheck({
    paths: [],
    complete: false,
    partial: true,
    partialReason: "incomplete:scan-exception",
  });
  assert.equal(discardFallback.ok, false);
  assert.equal(discardFallback.reason, "unknown-checkout-process");
  assert.ok(discardFallback.next.includes(" # incomplete:scan-exception"), discardFallback.next);
});

// --- Adversarial Matrix (A1-A8 — MUST FAIL CLOSED) ---

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "A1: PID reuse (start 100 -> 200) in inspect, Loop 3, and failure fails closed (" + mode + ")",
    () => {
      const taskDir = "/proc/" + other + "/task/" + other;
      const base = baseProc();

      // A1a: PID reuse during inspect() on cwd stat ENOENT.
      {
        let reused = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") reused = false;
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat")
                return statLine(other, "S", 1, reused ? "200" : "100");
              return base.read(path);
            },
            stat(path) {
              if (path === taskDir + "/cwd") {
                reused = true;
                return fail("ENOENT");
              }
              return base.stat(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true, "A1a inspect reuse");
        assert.equal(view.partialReason, "changed:task-pid-reused (attempts=3/3)");
      }

      // A1b: PID reuse during Loop 3 recheck.
      {
        let loop2Done = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") loop2Done = false;
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/maps") {
                loop2Done = true;
                return "";
              }
              if (path === taskDir + "/stat")
                return statLine(other, "S", 1, loop2Done ? "200" : "100");
              return base.read(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true, "A1b Loop 3 reuse");
        assert.equal(view.partialReason, "changed:task-pid-reused (attempts=3/3)");
      }

      // A1c: PID reuse during failure() after EACCES.
      {
        let deniedSeen = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") deniedSeen = false;
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat")
                return statLine(other, "S", 1, deniedSeen ? "200" : "100");
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/root") {
                deniedSeen = true;
                return fail("EACCES");
              }
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true, "A1c failure reuse");
        assert.equal(
          view.partialReason,
          mode === "strict"
            ? "incomplete:denied-task-pid-reused"
            : "changed:denied-task-pid-reused (attempts=3/3)",
        );
      }
    },
  );
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "A2: pthread_exit() dead leader (Z, num_threads=2) while worker holds checkout rescans and detects worker (" +
      mode +
      ")",
    () => {
      const procDir = "/proc/" + other;
      const leaderDir = procDir + "/task/" + other;
      const workerDir = procDir + "/task/9999";
      const base = baseProc();
      let scans = 0;
      let leaderDead = false;
      const view = linuxPaths(
        {
          ...base,
          list(path) {
            if (path === "/proc") scans++;
            if (path === procDir + "/task") return [other, "9999"];
            if (path === leaderDir + "/fd") {
              leaderDead = true;
              return fail("EACCES");
            }
            if (path === workerDir + "/fd") return ["5"];
            return base.list(path);
          },
          read(path) {
            if (path === procDir + "/stat" || path === leaderDir + "/stat")
              return statLine(other, leaderDead ? "Z" : "S", 2, "100");
            if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
            if (path === leaderDir + "/maps") return "";
            if (path === workerDir + "/maps") return "1-2 r--p 0 0:0 0 " + target + "/lib.so\n";
            return base.read(path);
          },
          link(path) {
            if (path === leaderDir + "/ns/mnt" && leaderDead) return fail("ENOENT");
            if (path === workerDir + "/fd/5") return target + "/held";
            return base.link(path);
          },
        },
        undefined,
        mode === "strict" ? {} : scoped,
      );
      const m = view.match?.(target);
      assert.ok(m);
      assert.equal(scans, 2);
      assert.equal(view.partial, false);
      assert.equal(m.active, true);

      // Persistent pthread_exit() with silent empty maps (caught in Loop 3) fails closed.
      let persistentDead = false;
      const persistent = linuxPaths(
        {
          ...base,
          list(path) {
            if (path === "/proc") persistentDead = false;
            if (path === procDir + "/task") return [other, "9999"];
            return base.list(path);
          },
          read(path) {
            if (path === leaderDir + "/maps") {
              persistentDead = true;
              return "";
            }
            if (path === procDir + "/stat" || path === leaderDir + "/stat")
              return statLine(other, persistentDead ? "Z" : "S", 2, "100");
            if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
            return base.read(path);
          },
          link(path) {
            if (path === leaderDir + "/ns/mnt" && persistentDead) return fail("ENOENT");
            return base.link(path);
          },
        },
        undefined,
        mode === "strict" ? {} : scoped,
      );
      assert.equal(persistent.partial, true);
      assert.equal(persistent.partialReason, "changed:task-files-surviving-threads (attempts=3/3)");
    },
  );
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "A3: live dumpable=0 / setuid execve (S, same start, EACCES) fails closed (" + mode + ")",
    () => {
      const taskDir = "/proc/" + other + "/task/" + other;
      const base = baseProc();
      const view = linuxPaths(
        {
          ...base,
          list(path) {
            if (path === taskDir + "/fd") return fail("EACCES");
            return base.list(path);
          },
          read(path) {
            if (path === taskDir + "/maps") return fail("EACCES");
            return base.read(path);
          },
          link(path) {
            if (path === taskDir + "/ns/mnt") return fail("EACCES");
            return base.link(path);
          },
        },
        undefined,
        mode === "strict" ? {} : scoped,
      );
      const m = view.match?.(target);
      assert.ok(m);
      if (mode === "strict") assert.equal(view.partial, true);
      else assert.ok(view.partial === true || m.uncertain !== undefined);
    },
  );
}

for (const errCode of ["ENOENT", "EINVAL"] as const) {
  void test(
    "A4: broken procfs live FD stat " + errCode + " while link stays live fails closed",
    () => {
      const taskDir = "/proc/" + other + "/task/" + other;
      const fdLink = taskDir + "/fd/5";
      const base = baseProc();
      const view = linuxPaths({
        ...base,
        list(path) {
          if (path === taskDir + "/fd") return ["5"];
          return base.list(path);
        },
        link(path) {
          if (path === fdLink) return "/tmp/x";
          return base.link(path);
        },
        stat(path) {
          if (path === fdLink) return fail(errCode);
          return base.stat(path);
        },
      });
      assert.equal(view.partial, true);
      assert.equal(
        view.partialReason,
        errCode === "ENOENT"
          ? "incomplete:inspect-fd-stat-gone"
          : "incomplete:inspect-link-stat-gone",
      );
    },
  );
}

for (const linkName of ["cwd", "root", "exe"] as const) {
  void test("A5: live " + linkName + " stat ENOENT on live S task fails closed", () => {
    const taskDir = "/proc/" + other + "/task/" + other;
    const base = baseProc();
    const view = linuxPaths({
      ...base,
      stat(path) {
        if (path === taskDir + "/" + linkName) return fail("ENOENT");
        return base.stat(path);
      },
    });
    assert.equal(view.partial, true);
    assert.equal(view.partialReason, "incomplete:inspect-link-stat-gone");
  });
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test("A6: persistent unshare(CLONE_NEWNS) fails closed (" + mode + ")", () => {
    const taskDir = "/proc/" + other + "/task/" + other;
    let nsCalls = 0;
    const base = baseProc();
    const view = linuxPaths(
      {
        ...base,
        list(path) {
          if (path === "/proc") nsCalls = 0;
          return base.list(path);
        },
        link(path) {
          if (path === taskDir + "/ns/mnt") return ++nsCalls === 1 ? "mnt:[1]" : "mnt:[9]";
          return base.link(path);
        },
      },
      undefined,
      mode === "strict" ? {} : scoped,
    );
    assert.equal(view.partial, true);
    assert.equal(view.partialReason, "changed:task-ns-changed (attempts=3/3)");
  });
}

void test("A7: persistent mountinfo churn fails closed across all scan attempts", () => {
  let reads = 0;
  const base = baseProc();
  const view = linuxPaths({
    ...base,
    read(path) {
      if (path === "/proc/self/mountinfo") {
        reads++;
        return (
          rootMount + procMount + "80 10 0:90 / /tmp" + String(reads) + " rw - tmpfs tmpfs rw\n"
        );
      }
      return base.read(path);
    },
  });
  assert.equal(view.partial, true);
  assert.equal(view.partialReason, "changed:mountinfo-snapshot-changed (attempts=3/3)");
});

for (const [label, patch] of [
  [
    "hidepid=2",
    (base: MockProc): MockProc => ({
      ...base,
      read: (path) =>
        path === "/proc/self/mountinfo"
          ? rootMount + "52 10 0:25 / /proc rw - proc proc rw,hidepid=2\n"
          : base.read(path),
    }),
  ],
  [
    "chroot",
    (base: MockProc): MockProc => ({
      ...base,
      stat: (path) => (path === "/proc/1/root" ? { dev: 1n, ino: 99n } : base.stat(path)),
    }),
  ],
  [
    "ns/mnt EACCES",
    (base: MockProc): MockProc => ({
      ...base,
      link: (path) =>
        path === "/proc/" + other + "/task/" + other + "/ns/mnt" ? fail("EACCES") : base.link(path),
    }),
  ],
] as const) {
  void test("A8: structural !scanComplete (" + label + ") does not retry and fails closed", () => {
    let scans = 0;
    const base = baseProc();
    const patched = patch(base);
    const view = linuxPaths({
      ...patched,
      list(path) {
        if (path === "/proc") scans++;
        return patched.list(path);
      },
    });
    assert.equal(scans, 1);
    assert.equal(view.partial, true);
  });
}

void test("oldest foreign mount-ns reader wins over younger task at /", () => {
  const dOld = "/proc/" + peer + "/task/" + peer;
  const dYoung = "/proc/" + other + "/task/" + other;
  const base = baseProc();
  const readTables: string[] = [];
  const view = linuxPaths({
    ...base,
    list(path) {
      if (path === "/proc") return ["1", self, other, peer];
      return base.list(path);
    },
    read(path) {
      if (path === dYoung + "/stat") return statLine(other, "S", 1, "500");
      if (path === dOld + "/stat") return statLine(peer, "S", 1, "100");
      if (path === dOld + "/mountinfo" || path === dYoung + "/mountinfo") {
        readTables.push(path);
        return foreignBind;
      }
      return base.read(path);
    },
    link(path) {
      if (path === dYoung + "/ns/mnt" || path === dOld + "/ns/mnt") return "mnt:[2]";
      if (path === dOld + "/cwd") return "/mnt/wt";
      return base.link(path);
    },
    stat(path) {
      if (path === target || path === dOld + "/cwd" || path === dOld + "/root/mnt/wt")
        return { dev: 1n, ino: 7n };
      if (path === "/mnt/wt") return fail("ENOENT");
      return base.stat(path);
    },
  });
  assert.equal(view.partial, false);
  assert.deepEqual(readTables, [dOld + "/mountinfo", dOld + "/mountinfo"]);
  assert.equal(view.match?.(target).active, true);
});

// --- Round 1 Review Regression Tests (F1, F2) ---

void test("F1: same-uid-visible leader EACCES then pthread_exit() Z (num_threads=2) before exception() rescans or fails closed", () => {
  const procDir = "/proc/" + other;
  const leaderDir = procDir + "/task/" + other;
  const workerDir = procDir + "/task/9999";
  const base = baseProc();

  // Transient: Scan 1 leader hits EACCES while live, then turns Z (num_threads=2)
  // before exception(); Scan 2 sees leader already Z and inspects live worker holding checkout.
  {
    let scans = 0;
    let leaderStatReads = 0;
    let leaderDead = false;
    const view = linuxPaths(
      {
        ...base,
        list(path) {
          if (path === "/proc") scans++;
          if (path === procDir + "/task") return [other, "9999"];
          if (path === workerDir + "/fd") return ["5"];
          return base.list(path);
        },
        read(path) {
          if (path === leaderDir + "/stat") {
            leaderStatReads++;
            // Scan 1: read 1 (Loop 1) and read 2 (failure()) are live S;
            // read 3+ (exception() checkStart) is Z with num_threads=2.
            if (scans === 1 && leaderStatReads >= 3) leaderDead = true;
            return statLine(other, leaderDead ? "Z" : "S", 2, "100");
          }
          if (path === procDir + "/stat") return statLine(other, leaderDead ? "Z" : "S", 2, "100");
          if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
          return base.read(path);
        },
        link(path) {
          if (path === leaderDir + "/ns/mnt") return fail("EACCES");
          if (path === workerDir + "/fd/5") return target + "/held";
          return base.link(path);
        },
      },
      undefined,
      scoped,
    );
    const m = view.match?.(target);
    assert.ok(m);
    assert.equal(scans, 2);
    assert.equal(view.partial, false);
    assert.equal(m.active, true);
  }

  // Persistent: leader hits EACCES while live then turns Z (num_threads=2) before
  // exception() on every scan -> must fail closed, never return partial=false & clear.
  {
    let leaderStatReads = 0;
    const view = linuxPaths(
      {
        ...base,
        list(path) {
          if (path === "/proc") leaderStatReads = 0;
          if (path === procDir + "/task") return [other, "9999"];
          return base.list(path);
        },
        read(path) {
          if (path === leaderDir + "/stat") {
            leaderStatReads++;
            return statLine(other, leaderStatReads >= 3 ? "Z" : "S", 2, "100");
          }
          if (path === procDir + "/stat")
            return statLine(other, leaderStatReads >= 3 ? "Z" : "S", 2, "100");
          if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
          return base.read(path);
        },
        link(path) {
          if (path === leaderDir + "/ns/mnt") return fail("EACCES");
          return base.link(path);
        },
      },
      undefined,
      scoped,
    );
    assert.equal(view.partial, true);
    assert.equal(view.partialReason, "changed:task-files-surviving-threads (attempts=3/3)");
  }
});

for (const mode of ["strict", "same-uid-visible"] as const) {
  for (const probeFailAt of [3, 4] as const) {
    void test(
      "F2: EINVAL on /fd/<n> readlink re-probe (call " +
        String(probeFailAt) +
        ") stays fail-closed (" +
        mode +
        ")",
      () => {
        const taskDir = "/proc/" + other + "/task/" + other;
        const fdLink = taskDir + "/fd/5";
        let linkCalls = 0;
        const base = baseProc();
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") linkCalls = 0;
              if (path === taskDir + "/fd") return ["5"];
              return base.list(path);
            },
            link(path) {
              if (path === fdLink) {
                linkCalls++;
                if (linkCalls >= probeFailAt) return fail("EINVAL");
                return "/tmp/file-" + String(linkCalls);
              }
              return base.link(path);
            },
            stat(path) {
              if (path === fdLink) return fail("ENOENT");
              return base.stat(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true);
        assert.equal(view.partialReason, "incomplete:inspect-fd-stat-gone");
      },
    );
  }
}

// --- Round 2 Review Regression Tests (F4) ---

for (const deniedLink of ["ns/mnt", "root", "cwd"] as const) {
  void test(
    "F4: same-uid-visible allowlisted leader EACCES on /" +
      deniedLink +
      " still scans readable sibling worker /fd",
    () => {
      const procDir = "/proc/" + other;
      const leaderDir = procDir + "/task/" + other;
      const workerDir = procDir + "/task/9999";
      const base = baseProc();
      let scans = 0;
      let workerFdReads = 0;
      const view = linuxPaths(
        {
          ...base,
          list(path) {
            if (path === "/proc") scans++;
            if (path === procDir + "/task") return [other, "9999"];
            if (path === workerDir + "/fd") {
              workerFdReads++;
              return ["5"];
            }
            return base.list(path);
          },
          read(path) {
            if (path === procDir + "/status" || path === leaderDir + "/status")
              return (
                "Name:\tssh-agent\nUid:\t" + selfUid + "\t" + selfUid + "\nNSpid:\t" + other + "\n"
              );
            if (path === procDir + "/stat" || path === leaderDir + "/stat")
              return statLine(other, "S", 2, "100", "ssh-agent");
            if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100", "ssh-agent");
            return base.read(path);
          },
          link(path) {
            if (path === leaderDir + "/" + deniedLink) return fail("EACCES");
            if (path === workerDir + "/fd/5") return target + "/open";
            return base.link(path);
          },
        },
        undefined,
        scoped,
      );
      const m = view.match?.(target);
      assert.ok(m);
      assert.equal(scans, 1);
      assert.ok(
        workerFdReads >= 1,
        "expected readable sibling worker /fd to be scanned, got " + String(workerFdReads),
      );
      assert.equal(view.partial, false);
      assert.equal(m.active, true);
      assert.equal(m.uncertain, undefined);
    },
  );
}

// --- tools-v0.22.1 PF_EXITING Matrix (T4-T7) ---

const pfExitingFlags = 0x40000c;

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "T4: single-threaded PF_EXITING (state=R, flags=0x40000c, threads=1) post-ns/mnt-gone is harmless in " +
      mode,
    () => {
      const procDir = "/proc/" + other;
      const taskDir = procDir + "/task/" + other;
      const base = baseProc();

      // T4a: /fd EACCES + /ns/mnt ENOENT in failure().
      {
        let scans = 0;
        let exiting = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") {
                scans++;
                exiting = false;
              }
              if (path === taskDir + "/fd") {
                exiting = true;
                return fail("EACCES");
              }
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(
                  other,
                  exiting ? "R" : "S",
                  1,
                  "100",
                  "w",
                  exiting ? pfExitingFlags : 0,
                );
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/ns/mnt" && exiting) return fail("ENOENT");
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        const m = view.match?.(target);
        assert.ok(m);
        assert.equal(view.partial, false, view.partialReason);
        assert.equal(scans, 1);
        assert.equal(m.uncertain, undefined);
        if (mode === "same-uid-visible") assert.equal(m.linuxProcessEvidence?.sameUidDenied, 0);
      }

      // T4b: Loop 3 /ns/mnt ENOENT on single-threaded PF_EXITING task.
      {
        let scans = 0;
        let exiting = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") {
                scans++;
                exiting = false;
              }
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/maps") {
                exiting = true;
                return "";
              }
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(
                  other,
                  exiting ? "R" : "S",
                  1,
                  "100",
                  "w",
                  exiting ? pfExitingFlags : 0,
                );
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/ns/mnt" && exiting) return fail("ENOENT");
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, false, view.partialReason);
        assert.equal(scans, 1);
        assert.equal(view.match?.(target).active, false);
      }
    },
  );
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "T5 (adversarial): live state=R without PF_EXITING (flags=0) whose ns/mnt returns ENOENT stays partial (" +
      mode +
      ")",
    () => {
      const procDir = "/proc/" + other;
      const taskDir = procDir + "/task/" + other;
      const base = baseProc();

      // T5a: /fd EACCES + /ns/mnt ENOENT with flags=0.
      {
        let scans = 0;
        let nsGone = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") {
                scans++;
                nsGone = false;
              }
              if (path === taskDir + "/fd") {
                nsGone = true;
                return fail("EACCES");
              }
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(other, "R", 1, "100", "w", 0);
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/ns/mnt" && nsGone) return fail("ENOENT");
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true);
        assert.equal(view.partialReason, "incomplete:denied-task-ns-gone");
        assert.equal(scans, 1);
      }

      // T5b: Loop 3 /ns/mnt ENOENT with flags=0.
      {
        let scans = 0;
        let nsGone = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") {
                scans++;
                nsGone = false;
              }
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/maps") {
                nsGone = true;
                return "";
              }
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(other, "R", 1, "100", "w", 0);
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/ns/mnt" && nsGone) return fail("ENOENT");
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true);
        assert.equal(view.partialReason, "incomplete:task-ns-gone-while-live");
        assert.equal(scans, 1);
      }
    },
  );
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "T6 (adversarial): multi-threaded PF_EXITING leader (threads=2, files=true) whose ns/mnt returns ENOENT rescans or fails closed (" +
      mode +
      ")",
    () => {
      const procDir = "/proc/" + other;
      const leaderDir = procDir + "/task/" + other;
      const workerDir = procDir + "/task/9999";
      const base = baseProc();

      // T6a: /fd EACCES + /ns/mnt ENOENT on leader -> surviving-threads -> rescan detects live worker holding checkout.
      {
        let scans = 0;
        let leaderExiting = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") scans++;
              if (path === procDir + "/task") return scans === 1 ? [other, "9999"] : ["9999"];
              if (path === leaderDir + "/fd") {
                leaderExiting = true;
                return fail("EACCES");
              }
              if (path === workerDir + "/fd") return ["5"];
              return base.list(path);
            },
            read(path) {
              if (path === procDir + "/stat" || path === leaderDir + "/stat")
                return statLine(
                  other,
                  leaderExiting ? "R" : "S",
                  2,
                  "100",
                  "w",
                  leaderExiting ? pfExitingFlags : 0,
                );
              if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
              if (path === leaderDir + "/maps") return "";
              if (path === workerDir + "/maps") return "1-2 r--p 0 0:0 0 " + target + "/lib.so\n";
              return base.read(path);
            },
            link(path) {
              if (path === leaderDir + "/ns/mnt" && leaderExiting) return fail("ENOENT");
              if (path === workerDir + "/fd/5") return target + "/held";
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        const m = view.match?.(target);
        assert.ok(m);
        assert.equal(scans, 2);
        assert.equal(view.partial, false, view.partialReason);
        assert.equal(m.active, true);
      }

      // T6b: Persistent multi-threaded PF_EXITING leader in Loop 3 MUST stay fail-closed with surviving-threads.
      {
        let leaderExiting = false;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") leaderExiting = false;
              if (path === procDir + "/task") return [other, "9999"];
              return base.list(path);
            },
            read(path) {
              if (path === leaderDir + "/maps") {
                leaderExiting = true;
                return "";
              }
              if (path === procDir + "/stat" || path === leaderDir + "/stat")
                return statLine(
                  other,
                  leaderExiting ? "R" : "S",
                  2,
                  "100",
                  "w",
                  leaderExiting ? pfExitingFlags : 0,
                );
              if (path === workerDir + "/stat") return statLine("9999", "S", 2, "100");
              return base.read(path);
            },
            link(path) {
              if (path === leaderDir + "/ns/mnt" && leaderExiting) return fail("ENOENT");
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true);
        assert.equal(view.partialReason, "changed:task-files-surviving-threads (attempts=3/3)");
      }
    },
  );
}

for (const mode of ["strict", "same-uid-visible"] as const) {
  void test(
    "T7 (adversarial): PF_EXITING task with LIVE ns/mnt still detects open checkout file and never silently drops /fd EACCES (" +
      mode +
      ")",
    () => {
      const procDir = "/proc/" + other;
      const taskDir = procDir + "/task/" + other;
      const base = baseProc();

      // T7a: PF_EXITING (flags=0x4) with live /ns/mnt holding an open checkout file -> active=true.
      {
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === taskDir + "/fd") return ["5"];
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(other, "R", 1, "100", "w", 0x4);
              return base.read(path);
            },
            link(path) {
              if (path === taskDir + "/fd/5") return target + "/held-while-exiting";
              return base.link(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        const m = view.match?.(target);
        assert.ok(m);
        assert.equal(view.partial, false, view.partialReason);
        assert.equal(m.active, true);
      }

      // T7b: PF_EXITING (flags=0x4) with live /ns/mnt throwing EACCES on /fd -> sets changed=true (task-exiting), never silently dropped.
      {
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === taskDir + "/fd") return fail("EACCES");
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(other, "R", 1, "100", "w", 0x4);
              return base.read(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(view.partial, true);
        assert.equal(view.partialReason, "changed:task-exiting (attempts=3/3)");
      }

      // T7c: Transient PF_EXITING with live /ns/mnt on scan 1 retries and recovers once exited on scan 2.
      {
        let scans = 0;
        const view = linuxPaths(
          {
            ...base,
            list(path) {
              if (path === "/proc") {
                scans++;
                return scans === 1 ? ["1", self, other] : ["1", self];
              }
              if (path === taskDir + "/fd") return fail("EACCES");
              return base.list(path);
            },
            read(path) {
              if (path === taskDir + "/stat" || path === procDir + "/stat")
                return statLine(other, "R", 1, "100", "w", 0x4);
              return base.read(path);
            },
          },
          undefined,
          mode === "strict" ? {} : scoped,
        );
        assert.equal(scans, 2);
        assert.equal(view.partial, false, view.partialReason);
      }
    },
  );
}
