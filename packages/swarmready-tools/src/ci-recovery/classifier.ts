import type {
  FailureClass,
  FailureResult,
  FailureSample,
  FailureSignature,
  JobStep,
} from "./types.ts";

export type * from "./types.ts";

const precedence = [
  "infrastructure",
  "environment",
  "intermittent-test",
  "functional-defect",
] as const satisfies readonly FailureClass[];

// One layout for every signature, so the native build keeps a single struct shape.
interface TableSignature {
  readonly id: string;
  readonly classification: FailureClass;
  readonly pattern: RegExp;
  readonly stripTerminalControls: boolean;
  // 1-based capture indices named testId; duplicate names across alternatives each appear.
  readonly testIdGroups: readonly number[];
}

// Match each reporter's full line, including the whitespace and punctuation it owns.
const pnpmFetchCode = String.raw`ERR_PNPM_FETCH_5\d{2}`;
const pnpmResolverCode = "ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR";
const pnpmRegistryRequest = String.raw`GET https?://\S+: [^\r\n]* - 5\d{2}`;
const pnpmConnection = new RegExp(
  [
    // pnpm 9 and 10 use thin spaces on both sides of the code.
    String.raw`^\u2009${pnpmFetchCode}\u2009 ${pnpmRegistryRequest}$`,
    String.raw`^\u2009ERR_PNPM_META_FETCH_FAIL\u2009 GET https?://\S+: request to https?://\S+ failed, reason: ` +
      String.raw`(?:(?:read |connect |getaddrinfo )?(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)(?: [^\r\n]+)?|socket hang up)$`,
    // pnpm 11 brackets the code and pnpm 12 prints it as a standalone headline.
    String.raw`^\[${pnpmFetchCode}\] ${pnpmRegistryRequest}$`,
    String.raw`^Error: (?:${pnpmFetchCode}|${pnpmResolverCode})$`,
    String.raw`^  [├╰]─▶ (?:${pnpmResolverCode}: Failed to fetch metadata from https?://[^\r\n]+|` +
      String.raw`(?:Failed to resolve dependency tree: Failed to resolve dependency: )?Tarball server returned HTTP 5\d{2} for https?://\S+)$`,
  ].join("|"),
  "u",
);

// Git embeds libcurl's detail after its own column-zero diagnostic prefix.
// The lookahead finds the cause without retrying it at every occurrence if the line has an embedded CR.
const gitTransportFailure = String.raw`(?=[^\r\n]*\b(?:[Cc]onnection reset by peer|ECONNRESET|ETIMEDOUT|[Tt]imed out)\b)[^\r\n]*`;
const gitRemoteTransient = new RegExp(
  [
    String.raw`^fatal: unable to access 'https?://[^'\r\n]+': (?:The requested URL returned error: 50[0234][ \t]*|${gitTransportFailure})$`,
    String.raw`^error: RPC failed; HTTP (?<status>50[0234]) curl 22 The requested URL returned error: \k<status>[ \t]*$`,
    String.raw`^error: RPC failed; curl (?:28|35|56) ${gitTransportFailure}$`,
  ].join("|"),
  "u",
);

// Find the 1-based capture indices of the groups named name in an ECMAScript
// pattern source, so a match reads match[index] instead of match.groups. One
// pass: skip escapes and character classes, and count every ( that opens a
// capture: plain ( and (?<name>, never (?: (?= (?! (?<= (?<! or a modifier
// group. A v-flag class can nest, but an unescaped ( inside it is a syntax
// error, so ending the class at its first ] counts the same groups.
export function findNamedGroupIndices(source: string, name: string): number[] {
  return scanGroups(source, name).indices;
}

function scanGroups(source: string, name: string): { count: number; indices: number[] } {
  const header = "(?<" + name + ">";
  const indices: number[] = [];
  let group = 0;
  let inClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      if (source.charAt(index + 1) !== "?") {
        group += 1;
      } else if (source.charAt(index + 2) === "<") {
        const next = source.charAt(index + 3);
        if (next !== "=" && next !== "!") {
          group += 1;
          if (source.slice(index, index + header.length) === header) indices.push(group);
        }
      }
    }
  }
  return { count: group, indices };
}

function tableSignature(
  id: string,
  classification: FailureClass,
  pattern: RegExp,
  stripTerminalControls: boolean,
): TableSignature {
  const { count, indices } = scanGroups(pattern.source, "testId");
  // A leading empty alternative matches at once, so the result holds every capture
  // without running the pattern. If the scan disagrees with the engine, extract no
  // test IDs (fail closed).
  const captures = new RegExp("|(?:" + pattern.source + ")", pattern.flags).exec("");
  const agrees = captures !== null && captures.length - 1 === count;
  return {
    id,
    classification,
    pattern,
    stripTerminalControls,
    testIdGroups: agrees ? indices : [],
  };
}

const signatures: readonly TableSignature[] = [
  tableSignature(
    "actions-download-info",
    "infrastructure",
    /^Failed to resolve action download info(?:\.|$|\s)/u,
    false,
  ),
  tableSignature(
    "actions-http-timeout",
    "infrastructure",
    /^(?:The )?HTTP request timed out(?: after \d{2}:\d{2}:\d{2})?\.?\s*$/u,
    false,
  ),
  tableSignature(
    "registry-connection",
    "infrastructure",
    /^Error response from daemon: (?:Get|Head)[^\r\n]{0,2048}(?:connection reset by peer|TLS handshake timeout|(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Timeout))\s*$/iu,
    false,
  ),
  tableSignature(
    "runner-communication",
    "infrastructure",
    /^The (?:self-hosted|hosted) runner(?:: [^\r\n]{1,256}?)? (?:lost communication|lost connection|stopped communicating) with (?:the server|GitHub)\b/iu,
    false,
  ),
  tableSignature(
    "npm-connection",
    "infrastructure",
    /^npm (?:error|ERR!) code (?:ECONNRESET|ETIMEDOUT)\s*$/iu,
    false,
  ),
  tableSignature("pnpm-connection", "infrastructure", pnpmConnection, true),
  tableSignature("git-remote-transient", "infrastructure", gitRemoteTransient, true),
  tableSignature(
    "disk-full",
    "environment",
    /^(?:(?:Error: )?ENOSPC: |write [^:]{1,512}: )?no space left on device\b/iu,
    false,
  ),
  tableSignature(
    "runner-oom",
    "environment",
    /^The container terminated with reason OOMKilled\s*$/iu,
    false,
  ),
  tableSignature(
    "confirmed-test-retry",
    "intermittent-test",
    /^SWARMREADY_INTERMITTENT_TEST (?<testId>\S+)\s*$/u,
    false,
  ),
];

for (const { id, pattern } of signatures) {
  if (pattern.global || pattern.sticky) {
    throw new Error(`Remove the g and y flags from the built-in CI recovery signature ${id}.`);
  }
}

const timestamp = /^\uFEFF?(?:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z )?/u;
const errorPrefix = "##[error]";
const runGroup = "##[group]Run ";
const postCleanup = "Post job cleanup.";
const jobCleanup = "Cleaning up orphan processes";
const nonzeroExit = /^Process completed with exit code -?[1-9]\d*\.?\s*$/u;
const functionalFailure =
  /^\s*(?:AssertionError\b|not ok \d+\b|FAIL\s+|\d+ tests? failed\b|(?:ℹ fail [1-9]\d*|[1-9]\d* failed)\s*$)/u;
const pytestFailure =
  /^\s*(?:FAILED (?:\S+?::\S|.+?\.py(?:\s|$))|={2,} +[1-9]\d* failed\b[^=]*={2,}\s*$|[1-9]\d* failed(?:, \d+ [a-z]+)* in \d+\.\d+s(?: \([\d:]+\))?\s*$)/u;
const pytestAssertion = /^\s*E[ \t]+(?:assert|AssertionError)\b/u;
// CSI, OSC and other ESC sequences. Each scan uses disjoint runs and stops at the next introducer.
const terminalControl =
  // oxlint-disable-next-line eslint/no-control-regex -- Match terminal control bytes.
  /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|(?:\u001B\]|\u009D)[^\u0007\u001B\u009B-\u009D]*(?:\u0007|\u001B\\|\u009C)|\u001B[ -/]*[0-Z\\^-~]/gu;
// oxlint-disable-next-line eslint/no-control-regex -- Match the CSI, OSC and ESC introducers.
const terminalIntroducer = /[\u001B\u009B\u009D]/u;
const stableTestId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/u;

interface LogStep {
  readonly header: string;
  readonly time: number;
  readonly output: string[];
  hasError: boolean;
}

function logSteps(log: string, hasTimeline: boolean, setup: JobStep | null): LogStep[] | null {
  const steps: LogStep[] = [];
  let step: LogStep | undefined;
  const setupEnd = Date.parse(setup?.completed_at ?? "");
  if (setup !== null) {
    step = {
      header: "Set up job",
      time: Date.parse(setup.started_at ?? ""),
      output: [],
      hasError: false,
    };
    steps.push(step);
  }
  let headerOpen = false;
  let ended = false;
  for (const raw of log.split(/\r?\n/u)) {
    const prefix = timestamp.exec(raw);
    const line = raw.slice(prefix?.[0].length ?? 0);
    const startsRun = line.startsWith(runGroup);
    if (startsRun || line === postCleanup || line === jobCleanup) {
      if (headerOpen || ended) return null;
      if (line === jobCleanup) {
        ended = true;
        step = undefined;
      } else {
        step = {
          header: line,
          time: Date.parse(`${prefix?.[1]}Z`),
          output: [],
          hasError: false,
        };
        steps.push(step);
        headerOpen = startsRun;
      }
    } else if (headerOpen) {
      headerOpen = line !== "##[endgroup]";
    } else if (line.trim() !== "" && !line.startsWith("##[group]") && line !== "##[endgroup]") {
      const isError = line.startsWith(errorPrefix);
      const message = isError ? line.slice(errorPrefix.length) : line;
      const isFailure = isError || nonzeroExit.test(message);
      if (step === undefined && isFailure) return null;
      if (step !== undefined) {
        if (step.header === "Set up job") {
          const time = Date.parse(`${prefix?.[1]}Z`);
          if (!(step.time <= time && time <= setupEnd)) return null;
        }
        step.hasError ||= isFailure;
        step.output.push(message);
      }
    }
  }
  return headerOpen || (hasTimeline && !ended && !(setup !== null && steps.length === 1))
    ? null
    : steps;
}

function failedLogSteps(log: string, timeline: readonly (JobStep | null)[] | undefined): LogStep[] {
  const first = timeline?.[0];
  const setup =
    first?.name === "Set up job" &&
    (first.conclusion === "failure" || first.conclusion === "timed_out")
      ? first
      : null;
  const steps = logSteps(log, timeline !== undefined, setup);
  if (steps === null) return [];
  if (timeline === undefined) {
    if (steps.some(({ header, hasError }) => header.startsWith(runGroup) && !hasError)) return [];
    return steps.filter(({ hasError }) => hasError);
  }

  // The jobs API supplies conclusions and execution order, including steps with custom names.
  let previousNumber = 0;
  let index = 0;
  const failing: LogStep[] = [];
  for (const [position, step] of timeline.entries()) {
    if (
      step === null ||
      typeof step.name !== "string" ||
      !Number.isSafeInteger(step.number) ||
      step.number <= previousNumber ||
      step.status !== "completed"
    )
      return [];
    previousNumber = step.number;
    if (step.conclusion === "skipped") continue;
    const failed = step.conclusion === "failure" || step.conclusion === "timed_out";
    if (!failed && step.conclusion !== "success") return [];
    if (
      (position === 0 && step.name === "Set up job") ||
      (position === timeline.length - 1 && step.name === "Complete job")
    ) {
      if (failed) {
        const block = steps[index++];
        if (position !== 0 || setup === null || block === undefined || block.output.length === 0)
          return [];
        failing.push(block);
      }
      continue;
    }

    const logged = steps[index++];
    const start = Date.parse(step.started_at ?? "");
    const end = Date.parse(step.completed_at ?? "");
    const isPost = step.name.startsWith("Post ");
    if (
      logged === undefined ||
      !(start <= logged.time && logged.time <= end) ||
      (isPost ? logged.header !== postCleanup : !logged.header.startsWith(runGroup)) ||
      (step.name.startsWith("Run ") && logged.header !== `##[group]${step.name}`)
    )
      return [];
    if (failed) failing.push(logged);
  }
  return index === steps.length ? failing : [];
}

function resultFor(
  classification: FailureClass,
  complete: boolean,
  ids: readonly string[],
  tests: readonly string[],
): FailureResult {
  const signatureIds = [...ids].sort();
  const testIds = [...tests].sort();
  const reason = complete ? `${signatureIds.length} matching signatures` : "incomplete sample";
  return {
    classification,
    complete,
    signatures: signatureIds,
    testIds,
    summary: `CI failure: ${classification} (${reason}, ${testIds.length} test IDs).`,
  };
}

function members(set: Set<string> | undefined): string[] {
  return set === undefined ? [] : [...set];
}

export function parseSignatures(input: unknown): FailureSignature[] {
  if (!Array.isArray(input)) throw new Error("Provide a JSON array of CI recovery signatures.");
  const records: readonly unknown[] = input;
  const ids = new Set(signatures.map(({ id }) => id));
  const parsed: FailureSignature[] = [];
  for (const record of records) {
    if (
      typeof record !== "object" ||
      record === null ||
      !("id" in record && "classification" in record && "pattern" in record)
    ) {
      throw new Error("Provide id, classification and pattern for each CI recovery signature.");
    }
    const { id, classification, pattern } = record;
    const failureClass = precedence.find((candidate) => candidate === classification);
    if (
      typeof id !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id) ||
      ids.has(id) ||
      failureClass === undefined ||
      typeof pattern !== "string" ||
      pattern.trim() === ""
    ) {
      throw new Error(
        "Use a unique kebab-case signature ID, a supported classification and a nonempty pattern.",
      );
    }
    ids.add(id);
    parsed.push({ id, classification: failureClass, pattern: new RegExp(pattern, "u") });
  }
  return parsed;
}

interface StepResult {
  readonly classification: FailureClass;
  readonly ids: readonly string[];
  readonly testIds: readonly string[];
}

function firstCapture(match: RegExpExecArray, groups: readonly number[]): string | undefined {
  for (const group of groups) {
    const value = match[group];
    if (value !== undefined) return value;
  }
  return undefined;
}

function classifyStep(lines: readonly string[], table: readonly TableSignature[]): StepResult {
  const matched = new Map<FailureClass, Set<string>>();
  const testIds = new Set<string>();
  let sawTransient = false;
  for (const line of lines) {
    const hadTransient = sawTransient;
    const output = terminalIntroducer.test(line) ? line.replace(terminalControl, "") : line;
    if (hadTransient) {
      // Keep raw-line vetoes that ANSI normalization could hide.
      if (
        functionalFailure.test(output) ||
        (output !== line && functionalFailure.test(line)) ||
        pytestFailure.test(output) ||
        pytestAssertion.test(output)
      ) {
        return { classification: "functional-defect", ids: [], testIds: [...testIds] };
      }
    }
    for (const { id, classification, pattern, stripTerminalControls, testIdGroups } of table) {
      const match =
        pattern.exec(line) ??
        (output !== line && stripTerminalControls ? pattern.exec(output) : null);
      if (match === null) continue;
      if (classification === "intermittent-test") {
        const testId = firstCapture(match, testIdGroups);
        if (testId === undefined || !stableTestId.test(testId)) continue;
        testIds.add(testId);
      }
      if (classification === "functional-defect" && hadTransient) {
        return { classification, ids: [id], testIds: [...testIds] };
      }
      sawTransient ||= classification !== "functional-defect";
      const ids = matched.get(classification) ?? new Set<string>();
      ids.add(id);
      matched.set(classification, ids);
    }
  }
  const classification =
    precedence.find((candidate) => matched.has(candidate)) ?? "functional-defect";
  return { classification, ids: members(matched.get(classification)), testIds: [...testIds] };
}

export function classifyFailure(
  sample: FailureSample,
  extraSignatures: readonly FailureSignature[] = [],
): FailureResult {
  if (
    !sample.complete ||
    sample.logs.length === 0 ||
    (sample.jobSteps !== undefined && sample.jobSteps.length !== sample.logs.length) ||
    sample.logs.some((log) => log === null || log.trim() === "")
  ) {
    return resultFor("functional-defect", false, [], []);
  }

  const table: TableSignature[] = [...signatures];
  for (const { id, classification, pattern } of extraSignatures) {
    const flags = pattern.flags.replaceAll(/[gy]/gu, "");
    table.push(tableSignature(id, classification, new RegExp(pattern.source, flags), false));
  }
  const matched = new Map<FailureClass, Set<string>>();
  const testIds = new Set<string>();
  let undelimited = false;
  for (const [index, log] of sample.logs.entries()) {
    const timeline = sample.jobSteps?.[index];
    if (sample.jobSteps !== undefined && !Array.isArray(timeline)) {
      return resultFor("functional-defect", false, [], []);
    }
    const steps = failedLogSteps(log ?? "", timeline);
    undelimited ||= steps.length === 0;
    for (const { output } of steps) {
      const step = classifyStep(output, table);
      const ids = matched.get(step.classification) ?? new Set<string>();
      for (const id of step.ids) ids.add(id);
      matched.set(step.classification, ids);
      if (step.classification === "intermittent-test") {
        for (const id of step.testIds) testIds.add(id);
      }
    }
  }
  const classification =
    undelimited || matched.has("functional-defect")
      ? "functional-defect"
      : (precedence.find((candidate) => matched.has(candidate)) ?? "functional-defect");
  return resultFor(
    classification,
    true,
    members(matched.get(classification)),
    classification === "intermittent-test" ? [...testIds] : [],
  );
}
