import { sampleContentionWindow } from "./contention.ts";
import type {
  ContentionTrigger,
  ContentionThresholds,
  TimeoutClassification,
  TimeoutTestFailure,
  TimeoutFailureAnalysis,
  TimeoutClassificationInput,
  TimeoutClassificationResult,
} from "./types.ts";

export const DEFAULT_CONTENTION_THRESHOLDS: ContentionThresholds = Object.freeze({
  minCoverage: 0.5,
  maxFiles: 3,
  cpuSome: 0.25,
  cpuFull: 0.1,
  memoryFull: 0.05,
  throttledPeriods: 0.2,
  stealRatio: 0.1,
});
const signals: readonly ContentionTrigger[] = [
  "cpuSome",
  "cpuFull",
  "memoryFull",
  "throttledPeriods",
  "stealRatio",
];

function hasFile(file: unknown): boolean {
  return typeof file === "string" && file.trim() !== "";
}

function veto(failure: TimeoutTestFailure): "functional" | "environment" | null {
  const { file, errorName, errorCode, message, timedOutByRunner } = failure;
  if (
    !hasFile(file) ||
    /^(?:Assertion|Type|Reference|Syntax|Range|URI|Eval|Parity)Error$/u.test(errorName ?? "") ||
    /\b(?:AssertionError|ParityError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|ERR_INVALID_ARG_TYPE|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|Expected values to be strictly|TypeError:|ReferenceError:|SyntaxError:)/iu.test(
      (errorCode ?? "") + " " + message,
    )
  )
    return "functional";
  if (
    /\b(?:ENOSPC|ERR_WORKER_OUT_OF_MEMORY|no space left on device|OOMKilled|JavaScript heap out of memory|FATAL ERROR:.*heap limit)\b/iu.test(
      (errorCode ?? "") + " " + message,
    )
  )
    return "environment";
  if (
    timedOutByRunner === true ||
    errorCode === "ETIMEDOUT" ||
    errorCode === "SQLITE_BUSY" ||
    errorName === "TimeoutError" ||
    ((errorName === "AbortError" || errorCode === "ABORT_ERR") &&
      /\b(?:timeout|timed out)\b/iu.test(message)) ||
    /\b(?:Test timed out|ETIMEDOUT|SQLITE_BUSY|The operation was aborted due to timeout|AbortSignal\.timeout)\b/iu.test(
      message,
    )
  )
    return null;
  return "functional";
}

function contention(triggers: readonly ContentionTrigger[]): TimeoutClassification {
  if (!triggers.includes("memoryFull")) return "contention-cpu";
  return triggers.length === 1 ? "contention-memory" : "contention-mixed";
}

function analyze(
  failure: TimeoutTestFailure,
  input: TimeoutClassificationInput,
): TimeoutFailureAnalysis {
  const { file, testName, startedAt, finishedAt } = failure;
  const window = sampleContentionWindow(input.samples, startedAt, finishedAt);
  const limits = DEFAULT_CONTENTION_THRESHOLDS;
  const eligible = signals.filter((key) => window.signalCoverage[key] >= limits.minCoverage);
  const blocked = veto(failure);
  const triggers =
    blocked === null ? eligible.filter((key) => (window[key] ?? 0) >= limits[key]) : [];
  const classification =
    blocked ??
    (!window.measured || window.coverage < limits.minCoverage || eligible.length === 0
      ? "unmeasured"
      : triggers.length === 0
        ? "performance"
        : contention(triggers));
  return { file, testName, classification, triggers, window };
}

export function classifyTimeouts(input: TimeoutClassificationInput): TimeoutClassificationResult {
  const failures = input.failures.map((failure) => analyze(failure, input));
  const failingFiles = [...new Set(failures.map((f) => f.file).filter(hasFile))];
  const triggers = signals.filter((key) => failures.some((f) => f.triggers.includes(key)));
  const priority: readonly TimeoutClassification[] = [
    "functional",
    "environment",
    "performance",
    "unmeasured",
  ];
  let classification: TimeoutClassification =
    priority.find((kind) => failures.some((f) => f.classification === kind)) ??
    contention(triggers);
  let reason: string = classification;
  if (input.processExit !== "completed") {
    classification = input.processExit === "oom" ? "environment" : "functional";
    reason = input.processExit === "oom" ? "process-oom" : "process-exit-" + input.processExit;
  } else if (failures.length === 0) {
    classification = "unmeasured";
    reason = "no-failures";
  } else if (failingFiles.length > DEFAULT_CONTENTION_THRESHOLDS.maxFiles)
    reason = "too-many-files";
  const recoverable =
    classification.startsWith("contention-") &&
    failingFiles.length > 0 &&
    failingFiles.length <= DEFAULT_CONTENTION_THRESHOLDS.maxFiles;
  const summary =
    (reason === classification ? classification : classification + " (" + reason + ")") +
    ", files=" +
    failingFiles.length +
    ", recoverable=" +
    recoverable;
  return { classification, recoverable, reason, failingFiles, triggers, failures, summary };
}
