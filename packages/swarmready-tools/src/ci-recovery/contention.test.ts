import assert from "node:assert/strict";
import test from "node:test";

import { createContentionSampler, sampleContentionWindow } from "./index.ts";

function stat(periods: number, throttled: number, usec: number) {
  return "nr_periods " + periods + "\nnr_throttled " + throttled + "\nthrottled_usec " + usec;
}

await test("sample leaf PSI, nearest finite quota and aggregate steal through delayed and final ticks", () => {
  let at = 0;
  let tick: () => void = () => assert.fail("missing timer");
  let stops = 0;
  const sampler = createContentionSampler({
    platform: "linux",
    procRoot: "/p",
    cgroupRoot: "/c",
    now: () => at,
    maxSamples: 2,
    schedule(callback, ms) {
      assert.equal(ms, 1000);
      tick = callback;
      return () => {
        stops++;
      };
    },
    readFile(path) {
      const files: Record<string, string> = {
        "/p/self/cgroup": "1:cpuset:/\n0::/job/task\n",
        "/c/job/task/cpu.max": "max 100000",
        "/c/job/cpu.max": "50000 100000",
        "/c/job/task/cpu.pressure":
          "some avg10=0.00 total=" + at * 250 + "\nfull total=" + at * 100,
        "/c/job/task/memory.pressure": "full total=" + at * 50,
        "/c/job/task/cpu.stat": stat(0, 0, 0),
        "/c/job/cpu.stat": stat(at, at / 5, at * 2),
        "/p/stat": "cpu  " + at * 9 + " 0 0 0 0 0 0 " + at + " " + at + " " + at + "\ncpu0 0",
      };
      return files[path] ?? null;
    },
  });
  sampler.start();
  sampler.start();
  at = 2500;
  tick();
  assert.deepEqual(sampler.samples(), [
    {
      startedAt: 0,
      endedAt: 2500,
      measured: true,
      cpuSome: 0.25,
      cpuFull: 0.1,
      memoryFull: 0.05,
      throttledPeriods: 0.2,
      throttledUsec: 5000,
      stealRatio: 0.1,
    },
  ]);
  assert.equal(sampler.sampleNow(), null);
  at = 3500;
  tick();
  at = 3550;
  assert.deepEqual(
    sampler.stop().map((s) => s.endedAt),
    [3500, 3550],
  );
  sampler.stop();
  assert.equal(stops, 1);
});

await test("missing, unreadable and idle quota counters cannot establish coverage", () => {
  for (const platform of ["darwin", "linux"]) {
    let at = 0;
    let reads = 0;
    const sampler = createContentionSampler({
      platform,
      now: () => at,
      readFile(path) {
        reads++;
        if (path.endsWith("/cpu.stat")) return stat(0, 0, 0);
        throw new Error("restricted");
      },
    });
    sampler.sampleNow();
    at = 1000;
    const sample = sampler.sampleNow();
    assert.ok(sample);
    assert.equal(sample.measured, false);
    assert.equal(sample.throttledPeriods, platform === "linux" ? 0 : null);
    assert.equal(sampleContentionWindow([sample], 0, 1000).coverage, 0);
    if (platform === "darwin") assert.equal(reads, 0);
  }
});

await test("reject traversal, malformed counters and resets independently", () => {
  let at = 0;
  const paths: string[] = [];
  const sampler = createContentionSampler({
    platform: "linux",
    now: () => at,
    readFile(path) {
      paths.push(path);
      if (path === "/proc/self/cgroup") return "0::/../host";
      if (path === "/proc/pressure/cpu") return at === 0 ? "some total=100" : "some total=99";
      if (path === "/proc/pressure/memory") return at === 0 ? "full total=0" : "full total=123x";
      if (path.endsWith("/cpu.stat")) return at === 0 ? stat(1, 1, 100) : stat(2, 2, 90);
      if (path === "/proc/stat") return at === 0 ? "cpu 10 0 0 0 0 0 0 0" : "cpu 9 0 0 0 0 0 0 100";
      return null;
    },
  });
  sampler.sampleNow();
  at = 1000;
  assert.deepEqual(sampler.sampleNow(), {
    startedAt: 0,
    endedAt: 1000,
    measured: false,
    cpuSome: null,
    cpuFull: null,
    memoryFull: null,
    throttledPeriods: null,
    throttledUsec: null,
    stealRatio: null,
  });
  assert.equal(
    paths.some((path) => path.includes("..")),
    false,
  );
  at = 2000;
  assert.equal(sampler.sampleNow()?.cpuSome, 0);
});

await test("clip and weight unsorted samples without counting overlaps twice", () => {
  const first = {
    startedAt: 0,
    endedAt: 1000,
    measured: true,
    cpuSome: 1,
    cpuFull: null,
    memoryFull: null,
    throttledPeriods: 0.25,
    throttledUsec: 100,
    stealRatio: null,
  };
  const second = { ...first, startedAt: 500, endedAt: 1500, cpuSome: 0, stealRatio: 0.1 };
  const window = sampleContentionWindow([second, first, first], 500, 2500);
  assert.equal(window.coverage, 0.5);
  assert.equal(window.cpuSome, 0.5);
  assert.equal(window.throttledUsec, 100);
  assert.equal(window.signalCoverage.stealRatio, 0.5);
  assert.equal(window.stealRatio, 0.1);
  assert.equal(window.memoryFull, null);
});

await test("steal alone measures an unconstrained VM and missing ticks leave a gap", () => {
  let at = 0;
  const sampler = createContentionSampler({
    platform: "linux",
    now: () => at,
    readFile(path) {
      if (path.endsWith("/cpu.stat")) return stat(0, 0, 0);
      if (path !== "/proc/stat" || at === 2000) return null;
      return "cpu " + at * 9 + " 0 0 0 0 0 0 " + at;
    },
  });
  for (at = 0; at <= 3000; at += 1000) sampler.sampleNow();
  const window = sampleContentionWindow(sampler.samples(), 0, 3000);
  assert.equal(window.coverage, 1 / 3);
  assert.equal(window.signalCoverage.stealRatio, 1 / 3);
  assert.equal(window.stealRatio, 0.1);
  assert.equal(window.cpuSome, null);
});
