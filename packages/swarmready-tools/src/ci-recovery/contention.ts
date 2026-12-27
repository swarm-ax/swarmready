import { readFileSync } from "node:fs";

import type {
  ContentionSample,
  ContentionWindow,
  ContentionSampler,
  ContentionSamplerOptions,
  ContentionTrigger,
} from "./types.ts";

type ReadCounterFile = (path: string) => string | null;
function sources(options: ContentionSamplerOptions, read: ReadCounterFile) {
  const proc = options.procRoot ?? "/proc";
  const root = options.cgroupRoot ?? "/sys/fs/cgroup";
  const relative = /^0::\/(.*)$/mu.exec(read(proc + "/self/cgroup") ?? "")?.[1];
  const parts = relative?.split("/").filter(Boolean) ?? [];
  const valid = relative !== undefined && !parts.includes("..") && !relative.includes("\0");
  const leaf = valid ? [root, ...parts].join("/") : null;
  let stat = root + "/cpu.stat";
  if (leaf !== null) {
    if (read(leaf + "/cpu.stat") !== null) stat = leaf + "/cpu.stat";
    for (let i = parts.length; i >= 0; i--) {
      const dir = [root, ...parts.slice(0, i)].join("/");
      if (/^[1-9]\d*\s+\d+\s*$/u.test(read(dir + "/cpu.max") ?? "")) {
        stat = dir + "/cpu.stat";
        break;
      }
    }
  }
  // Keep the source fixed so a transient read failure cannot mix counter domains.
  function pressure(kind: string) {
    const local = leaf + "/" + kind + ".pressure";
    return leaf !== null && read(local) !== null ? local : proc + "/pressure/" + kind;
  }
  return { cpu: pressure("cpu"), memory: pressure("memory"), stat, procStat: proc + "/stat" };
}

function counter(value: string | undefined) {
  if (value === undefined || !/^\d+$/u.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}
function snapshot(at: number, paths: ReturnType<typeof sources>, read: ReadCounterFile) {
  const cpu = read(paths.cpu) ?? "";
  const memory = read(paths.memory) ?? "";
  const stat = read(paths.stat) ?? "";
  const fields =
    /^cpu[ \t]+(.+)$/mu
      .exec(read(paths.procStat) ?? "")?.[1]
      ?.split(/\s+/u)
      .slice(0, 8) ?? [];
  return {
    at,
    cpuSome: counter(/^some[ \t]+.*?\btotal=(\S+)/mu.exec(cpu)?.[1]),
    cpuFull: counter(/^full[ \t]+.*?\btotal=(\S+)/mu.exec(cpu)?.[1]),
    memoryFull: counter(/^full[ \t]+.*?\btotal=(\S+)/mu.exec(memory)?.[1]),
    periods: counter(/^nr_periods[ \t]+(\S+)/mu.exec(stat)?.[1]),
    throttled: counter(/^nr_throttled[ \t]+(\S+)/mu.exec(stat)?.[1]),
    usec: counter(/^throttled_usec[ \t]+(\S+)/mu.exec(stat)?.[1]),
    ticks: fields.map(counter),
  };
}
type Snapshot = ReturnType<typeof snapshot>;
function delta(before: number | null, after: number | null) {
  return before === null || after === null || after < before ? null : after - before;
}
function steal(before: Snapshot, after: Snapshot) {
  // Guest ticks are already included in user and nice.
  let total = 0;
  let stolen = 0;
  for (let i = 0; i < 8; i++) {
    const diff = delta(before.ticks[i] ?? null, after.ticks[i] ?? null);
    if (diff === null) return null;
    total += diff;
    if (i === 7) stolen = diff;
  }
  return total > 0 ? stolen / total : null;
}
function interval(before: Snapshot, after: Snapshot): ContentionSample | null {
  const startedAt = before.at;
  const endedAt = after.at;
  const duration = endedAt - startedAt;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  function pressure(diff: number | null) {
    return diff === null ? null : Math.min(1, diff / (duration * 1000));
  }
  const cpuSome = pressure(delta(before.cpuSome, after.cpuSome));
  const cpuFull = pressure(delta(before.cpuFull, after.cpuFull));
  const memoryFull = pressure(delta(before.memoryFull, after.memoryFull));
  const periods = delta(before.periods, after.periods);
  const throttled = delta(before.throttled, after.throttled);
  const usec = delta(before.usec, after.usec);
  const valid = periods !== null && throttled !== null && usec !== null;
  const throttledPeriods = valid ? (periods > 0 ? Math.min(1, throttled / periods) : 0) : null;
  const stealRatio = steal(before, after);
  const measured =
    cpuSome !== null ||
    cpuFull !== null ||
    memoryFull !== null ||
    stealRatio !== null ||
    (valid && periods > 0);
  return {
    startedAt,
    endedAt,
    measured,
    cpuSome,
    cpuFull,
    memoryFull,
    throttledPeriods,
    throttledUsec: valid ? usec : null,
    stealRatio,
  };
}
function schedule(tick: () => void, ms: number) {
  const timer = setInterval(tick, ms);
  timer.unref();
  return () => clearInterval(timer);
}

export function createContentionSampler(options: ContentionSamplerOptions = {}): ContentionSampler {
  const now = options.now ?? Date.now;
  const limit = options.maxSamples ?? 7200;
  const ms = options.intervalMs ?? 1000;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(ms) || ms < 1)
    throw new RangeError("Use positive integer maxSamples and intervalMs");
  const history: ContentionSample[] = [];
  function read(path: string) {
    if ((options.platform ?? process.platform) !== "linux") return null;
    try {
      return options.readFile ? options.readFile(path) : readFileSync(path, "utf8");
    } catch {
      return null;
    }
  }
  let cancel: (() => void) | null = null;
  let paths: ReturnType<typeof sources> | null = null;
  let previous: Snapshot | null = null;
  function sampleNow() {
    paths ??= sources(options, read);
    const current = snapshot(now(), paths, read);
    const sample = previous === null ? null : interval(previous, current);
    previous = current;
    if (sample !== null) {
      history.push(sample);
      if (history.length > limit) history.shift();
    }
    return sample;
  }
  function start() {
    if (cancel !== null) return;
    paths = null;
    previous = null;
    sampleNow();
    cancel = (options.schedule ?? schedule)(sampleNow, ms);
  }
  function stop() {
    if (cancel !== null) {
      sampleNow();
      cancel();
      cancel = null;
      previous = null;
    }
    return history.slice();
  }
  return { start, sampleNow, stop, samples: () => history.slice() };
}

function validRatio(value: number | null) {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 1;
}
export function sampleContentionWindow(
  samples: readonly ContentionSample[],
  startedAt: number,
  finishedAt: number,
): ContentionWindow {
  const duration = finishedAt - startedAt;
  const sorted =
    Number.isFinite(duration) && duration > 0
      ? samples
          .filter(
            (s) =>
              s.measured === true &&
              Number.isFinite(s.startedAt) &&
              Number.isFinite(s.endedAt) &&
              s.startedAt < finishedAt &&
              s.endedAt > startedAt &&
              (validRatio(s.cpuSome) ||
                validRatio(s.cpuFull) ||
                validRatio(s.memoryFull) ||
                validRatio(s.throttledPeriods) ||
                validRatio(s.stealRatio)),
          )
          .sort((a, b) => a.startedAt - b.startedAt)
      : [];
  // Each signal owns a separate cursor. Earlier samples win on overlaps.
  function aggregate(key: ContentionTrigger | "throttledUsec" | null) {
    let cursor = startedAt;
    let covered = 0;
    let sum = 0;
    for (const s of sorted) {
      const value = key === null ? 1 : s[key];
      if (
        value === null ||
        !Number.isFinite(value) ||
        value < 0 ||
        (key !== "throttledUsec" && value > 1)
      )
        continue;
      const end = Math.min(finishedAt, s.endedAt);
      const overlap = end - Math.max(cursor, s.startedAt);
      if (overlap <= 0) continue;
      cursor = end;
      covered += overlap;
      sum +=
        key === "throttledUsec" ? (value * overlap) / (s.endedAt - s.startedAt) : value * overlap;
    }
    return {
      coverage: covered === 0 ? 0 : Math.min(1, covered / duration),
      value: covered === 0 ? null : key === "throttledUsec" ? sum : sum / covered,
    };
  }
  const coverage = aggregate(null).coverage;
  const cpuSome = aggregate("cpuSome");
  const cpuFull = aggregate("cpuFull");
  const memoryFull = aggregate("memoryFull");
  const throttledPeriods = aggregate("throttledPeriods");
  const stealRatio = aggregate("stealRatio");
  return {
    startedAt,
    finishedAt,
    measured: coverage > 0,
    coverage,
    signalCoverage: {
      cpuSome: cpuSome.coverage,
      cpuFull: cpuFull.coverage,
      memoryFull: memoryFull.coverage,
      throttledPeriods: throttledPeriods.coverage,
      stealRatio: stealRatio.coverage,
    },
    cpuSome: cpuSome.value,
    cpuFull: cpuFull.value,
    memoryFull: memoryFull.value,
    throttledPeriods: throttledPeriods.value,
    throttledUsec: aggregate("throttledUsec").value,
    stealRatio: stealRatio.value,
  };
}
