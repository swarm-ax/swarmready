import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { classifyFailure, findNamedGroupIndices, parseSignatures } from "./classifier.ts";

const fixtures = new URL("../test/fixtures/ci-recovery/", import.meta.url);

function fixture(name: string): string {
  return readFileSync(new URL(`${name}.log`, fixtures), "utf8");
}

function failedStep(output: string): string {
  return `##[group]Run example-command\n##[endgroup]\n${output}\nProcess completed with exit code 1.\n`;
}

const cases = [
  ["registry-connection", "infrastructure", fixture("infrastructure")],
  [
    "runner-communication",
    "infrastructure",
    failedStep("The hosted runner lost communication with the server."),
  ],
  ["npm-connection", "infrastructure", failedStep("npm error code ECONNRESET")],
  ["disk-full", "environment", fixture("environment")],
  ["runner-oom", "environment", failedStep("The container terminated with reason OOMKilled")],
  ["confirmed-test-retry", "intermittent-test", fixture("intermittent-test")],
  [null, "functional-defect", fixture("functional-defect")],
] as const;

for (const [signature, classification, log] of cases) {
  await test(`classifies ${signature ?? classification}`, () => {
    const result = classifyFailure({ complete: true, logs: [log] });
    assert.equal(result.classification, classification);
    assert.deepEqual(result.signatures, signature === null ? [] : [signature]);
  });
}

// GitHub names the runner after a colon in the messages it writes.
const runnerMessages = [
  "The hosted runner: GitHub Actions 15 lost communication with the server. Anything in your workflow that terminates the runner process, starves it for CPU/Memory, or blocks its network access can cause this error.",
  "The self-hosted runner: build-agent-3 lost communication with the server. Verify the machine is running and has a healthy network connection.",
];

for (const message of runnerMessages) {
  await test(`classifies the named runner message ${message.slice(0, 22)}`, () => {
    const result = classifyFailure({ complete: true, logs: [failedStep(`##[error]${message}`)] });
    assert.equal(result.classification, "infrastructure");
    assert.deepEqual(result.signatures, ["runner-communication"]);
  });
}

const networkFailures = [
  ["pnpm-fetch-503", "pnpm-connection"],
  ["pnpm-resolver-network", "pnpm-connection"],
  ["pnpm-tarball-503", "pnpm-connection"],
  ["pnpm-meta-reset", "pnpm-connection"],
  ["git-remote-502", "git-remote-transient"],
  ["git-rpc-502", "git-remote-transient"],
] as const;

for (const [name, signature] of networkFailures) {
  await test(`classifies ${name} and lets a later assertion veto it`, () => {
    const log = fixture(name);
    const failure = classifyFailure({ complete: true, logs: [failedStep(log)] });
    assert.equal(failure.classification, "infrastructure");
    assert.deepEqual(failure.signatures, [signature]);
    const assertion = classifyFailure({
      complete: true,
      logs: [failedStep(`${log}AssertionError: wrong result`)],
    });
    assert.equal(assertion.classification, "functional-defect");
    assert.deepEqual(assertion.signatures, []);
  });

  await test(`classifies colored ${name} and lets a later Vitest failure veto it`, () => {
    const log = fixture(name).replaceAll(/^.+$/gmu, "\x1b[31m$&\x1b[0m");
    const failure = classifyFailure({ complete: true, logs: [failedStep(log)] });
    assert.equal(failure.classification, "infrastructure");
    assert.deepEqual(failure.signatures, [signature]);
    const testFailure = classifyFailure({
      complete: true,
      logs: [failedStep(log + fixture("vitest-failure"))],
    });
    assert.equal(testFailure.classification, "functional-defect");
    assert.deepEqual(testFailure.signatures, []);
  });
}

for (const name of [
  "vitest-pnpm-assertion",
  "vitest-pnpm-assertion-color",
  "node-tap-pnpm-assertion",
]) {
  await test(`keeps ${name} functional when the assertion quotes a pnpm error`, () => {
    const result = classifyFailure({ complete: true, logs: [failedStep(fixture(name))] });
    assert.equal(result.classification, "functional-defect");
    assert.deepEqual(result.signatures, []);
  });
}

const networkDiagnosticVariants = [
  [
    "pnpm-connection",
    "\u2009ERR_PNPM_FETCH_503\u2009 GET http://127.0.0.1:18930/example-package: Service Unavailable - 503",
  ],
  [
    "pnpm-connection",
    "[ERR_PNPM_FETCH_503] GET http://127.0.0.1:18930/example-package: Service Unavailable - 503",
  ],
  ["pnpm-connection", "Error: ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR"],
  [
    "pnpm-connection",
    "  ├─▶ ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR: Failed to fetch metadata from https://registry.example.invalid/example-package: Connection refused",
  ],
  ["git-remote-transient", "error: RPC failed; curl 56 Recv failure: Connection reset by peer"],
  [
    "git-remote-transient",
    "fatal: unable to access 'http://127.0.0.1:18701/repo.git/': Recv failure: Connection reset by peer",
  ],
] as const;

function assertQuotedOutputStaysFunctional(output: string, description: string) {
  for (const prelude of ["", "AssertionError: different output\n"]) {
    const result = classifyFailure({ complete: true, logs: [failedStep(prelude + output)] });
    assert.equal(result.classification, "functional-defect", description);
    assert.deepEqual(result.signatures, [], description);
  }
}

const quotedDiagnosticFormats: Record<string, (line: string) => string> = {
  "unified diff context": (line) => ` ${line}`,
  "unified diff addition": (line) => `+${line}`,
  "unified diff removal": (line) => `-${line}`,
  "colored unified diff context": (line) => ` ${line}\x1b[m`,
  "colored unified diff addition": (line) => `\x1b[32m+\x1b[m\x1b[32m${line}\x1b[m`,
  "colored unified diff removal": (line) => `\x1b[31m-${line}\x1b[m`,
  "two-space indentation": (line) => `  ${line}`,
  "four-space indentation": (line) => `    ${line}`,
  "tab indentation": (line) => `\t${line}`,
  "block quote": (line) => `> ${line}`,
  "JSON string": (line) => JSON.stringify(line),
  "stack trace": (line) => `    at ${line}`,
  "TAP comment": (line) => `# ${line}`,
  "Vitest/Jest expected": (line) => `\x1b[32m- ${line}\x1b[39m`,
  "Vitest/Jest received": (line) => `\x1b[31m+ ${line}\x1b[39m`,
};

const networkDiagnosticLines = new Set([
  ...networkFailures.flatMap(([name]) => fixture(name).split("\n").filter(Boolean)),
  ...networkDiagnosticVariants.map(([, line]) => line),
]);

for (const [context, quote] of Object.entries(quotedDiagnosticFormats)) {
  await test(`keeps network diagnostics quoted by ${context} functional`, () => {
    for (const line of networkDiagnosticLines) {
      assertQuotedOutputStaysFunctional(quote(line), JSON.stringify(line));
    }
  });
}

for (const capture of [
  "diff-u-pnpm12",
  "git-diff-pnpm11",
  "git-diff-color-pnpm12",
  "git-diff-exit-code-drift",
]) {
  await test(`keeps the recorded ${capture} output functional`, () => {
    assertQuotedOutputStaysFunctional(fixture(capture), capture);
  });
}

await test("recognizes network diagnostic variants", () => {
  for (const [signature, line] of networkDiagnosticVariants) {
    const result = classifyFailure({ complete: true, logs: [failedStep(line)] });
    assert.deepEqual(result.signatures, [signature], line);
  }
  for (const reason of ["read ECONNRESET", "connect ETIMEDOUT", "getaddrinfo EAI_AGAIN"]) {
    const log = fixture("pnpm-meta-reset").replace("socket hang up", reason);
    const result = classifyFailure({ complete: true, logs: [failedStep(log)] });
    assert.deepEqual(result.signatures, ["pnpm-connection"], reason);
  }
});

await test("requires a pnpm reporter prefix and its matching message format", () => {
  for (const line of [
    "ERR_PNPM_FETCH_504",
    "\u2009Error: ERR_PNPM_FETCH_503",
    "\u2009ERR_PNPM_FETCH_503",
    "Error: ERR_PNPM_FETCH_503 while seeding the test registry",
    "Error:  ERR_PNPM_FETCH_503",
    "Error: [ERR_PNPM_FETCH_503] GET https://registry.example.invalid/example-package: Service Unavailable - 503",
    "[ERR_PNPM_FETCH_503] GET https://registry.example.invalid/example-package",
    "  ╰─▶ ERR_PNPM_FETCH_503",
    "  ╰─▶\tTarball server returned HTTP 503 for https://registry.example.invalid/example-package/-/example-package-1.0.0.tgz",
    "Tarball server returned HTTP 503 for https://registry.example.invalid/example-package/-/example-package-1.0.0.tgz",
  ]) {
    assertQuotedOutputStaysFunctional(line, line);
  }
});

await test("ignores offline misses, retry warnings, client errors and unscoped errnos", () => {
  for (const output of [
    "Error: ERR_PNPM_META_FETCH_FAIL\nError: ERR_PNPM_OUTDATED_LOCKFILE",
    "ERR_PNPM_NO_OFFLINE_TARBALL: Failed to fetch tarball for example-package@1.502.0 from https://registry.example.invalid/example-package/-/example-package-1.502.0.tgz in offline mode: snapshot not present in local store",
    "Error: ERR_PNPM_TARBALL_HTTP_STATUS\n  ╰─▶ Tarball server returned HTTP 404 for https://registry.example.invalid/example-package/-/example-package-1.502.0.tgz",
    "Error: ERR_PNPM_FETCH_401",
    "Error: ERR_PNPM_FETCH_404",
    "[WARN] GET https://registry.example.invalid/example-package error (ERR_PNPM_FETCH_503). Will retry in 10 seconds. 2 retries left.",
    "fatal: unable to access 'https://example.invalid/repo/': The requested URL returned error: 403",
    "fatal: unable to access 'https://example.invalid/repo/': Unsupported version 1.502.0",
    "error: RPC failed; HTTP 404 curl 22 The requested URL returned error: 404",
    "error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 502",
    "HTTP 502 curl 22 The requested URL returned error: 502",
    "curl: (22) The requested URL returned error: 404",
    "curl: (60) SSL certificate problem: self-signed certificate",
    "curl: (35) OpenSSL SSL_connect: wrong version number",
    "test diagnostic: read ECONNRESET",
  ]) {
    const result = classifyFailure({ complete: true, logs: [failedStep(output)] });
    assert.equal(result.classification, "functional-defect", output);
    assert.deepEqual(result.signatures, [], output);
  }
});

const curlSmokeFailures = [
  ["HTTP 500", "curl: (22) The requested URL returned error: 500"],
  ["HTTP 502", "curl: (22) The requested URL returned error: 502"],
  ["connection reset", fixture("curl-recv-reset").trimEnd()],
  ["TLS reset", fixture("curl-tls-reset").trimEnd()],
  ["timeout", "curl: (28) Operation timed out after 1001 milliseconds with 0 bytes received"],
] as const;

for (const [reason, output] of curlSmokeFailures) {
  await test(`keeps a curl smoke test's ${reason} failure functional by default`, () => {
    const name = "Run ./scripts/smoke.sh";
    const log =
      `2026-01-01T00:00:00Z ##[group]${name}\n##[endgroup]\n` +
      `${output}\nProcess completed with exit code 1.\nCleaning up orphan processes\n`;
    const result = classifyFailure({
      complete: true,
      logs: [log],
      jobSteps: [
        [
          {
            name,
            number: 1,
            status: "completed",
            conclusion: "failure",
            started_at: "2026-01-01T00:00:00Z",
            completed_at: "2026-01-01T00:00:01Z",
          },
        ],
      ],
    });
    assert.equal(result.classification, "functional-defect");
    assert.deepEqual(result.signatures, []);
  });
}

await test("infrastructure and environment retain precedence when every job is transient", () => {
  const logs = [fixture("intermittent-test"), fixture("environment")];
  assert.deepEqual(classifyFailure({ complete: true, logs }).testIds, []);
  assert.equal(classifyFailure({ complete: true, logs }).classification, "environment");
  logs.push(fixture("infrastructure"));
  const result = classifyFailure({ complete: true, logs });
  assert.equal(result.classification, "infrastructure");
  assert.deepEqual(result.testIds, []);
  assert.deepEqual(result, classifyFailure({ complete: true, logs: logs.reverse() }));
});

await test("functional jobs and undelimitable logs veto transient evidence", () => {
  for (const logs of [
    [fixture("infrastructure"), fixture("functional-defect")],
    [fixture("recovered-network")],
    [fixture("undelimited")],
    [fixture("functional-defect") + fixture("infrastructure")],
  ]) {
    const result = classifyFailure({ complete: true, logs });
    assert.equal(result.classification, "functional-defect");
    assert.deepEqual(result.signatures, []);
  }
});

await test("detail groups within a failing step are not step boundaries", () => {
  const result = classifyFailure({
    complete: true,
    logs: [failedStep("npm error code ECONNRESET\n##[group]Diagnostics\n##[endgroup]")],
  });
  assert.equal(result.classification, "infrastructure");
});

await test("missing, blank, and explicitly partial samples fail closed", () => {
  const log = fixture("infrastructure");
  for (const sample of [
    { complete: true, logs: [] },
    { complete: true, logs: [log, null] },
    { complete: true, logs: [log, " \n"] },
    { complete: false, logs: [log] },
  ]) {
    const result = classifyFailure(sample);
    assert.equal(result.classification, "functional-defect");
    assert.equal(result.complete, false);
    assert.deepEqual(result.signatures, []);
  }
});

await test("test IDs are validated, deduplicated and sorted", () => {
  const logs = [
    fixture("intermittent-test"),
    failedStep(
      "SWARMREADY_INTERMITTENT_TEST a/test.js::opens\nSWARMREADY_INTERMITTENT_TEST @invalid-id",
    ),
  ];
  assert.deepEqual(classifyFailure({ complete: true, logs }).testIds, [
    "a/test.js::opens",
    "checkout.test.ts::loads-cart",
  ]);
  assert.equal(
    classifyFailure({
      complete: true,
      logs: [failedStep("SWARMREADY_INTERMITTENT_TEST @invalid-id")],
    }).classification,
    "functional-defect",
  );
});

await test("consumer signatures extend the defaults and require valid records", () => {
  const signatures = parseSignatures([
    {
      id: "worker-boot",
      classification: "environment",
      pattern: "^worker image boot interrupted$",
    },
  ]);
  const result = classifyFailure(
    { complete: true, logs: [failedStep("worker image boot interrupted")] },
    signatures,
  );
  assert.equal(result.classification, "environment");
  assert.deepEqual(result.signatures, ["worker-boot"]);
  assert.equal(
    classifyFailure(
      { complete: true, logs: [failedStep("\x1b[31mworker image boot interrupted\x1b[0m")] },
      signatures,
    ).classification,
    "functional-defect",
  );
  assert.equal(
    classifyFailure({ complete: true, logs: [fixture("environment")] }, signatures).classification,
    "environment",
  );
  assert.throws(() =>
    parseSignatures([{ id: "disk-full", classification: "environment", pattern: "abc" }]),
  );
  assert.throws(() =>
    parseSignatures([{ id: "custom", classification: "environment", pattern: "[" }]),
  );
  assert.throws(() =>
    parseSignatures([{ id: "custom", classification: "unknown", pattern: "abc" }]),
  );
});

await test("an error followed by more output still marks the step as failed", () => {
  const log =
    failedStep("npm error code ECONNRESET") +
    "##[group]Run reporter\n##[endgroup]\n##[error]3 tests failed\nUploading report\n";
  assert.equal(
    classifyFailure({ complete: true, logs: [log] }).classification,
    "functional-defect",
  );
});

await test("a nested Run group cannot hide earlier output from the failing step", () => {
  const log = failedStep(
    "AssertionError: wrong result\n##[group]Run diagnostics\n##[endgroup]\nnpm error code ECONNRESET",
  );
  assert.equal(
    classifyFailure({ complete: true, logs: [log] }).classification,
    "functional-defect",
  );
});

await test("plain assertions and test counts veto a transient signature in the same step", () => {
  for (const marker of ["AssertionError: wrong result", "3 tests failed"]) {
    const log = failedStep(`npm error code ECONNRESET\n${marker}`);
    assert.equal(
      classifyFailure({ complete: true, logs: [log] }).classification,
      "functional-defect",
      marker,
    );
  }
});

// Excerpts captured from failing runs of each reporter. Keep Vitest's SGR bytes.
for (const reporter of ["vitest", "pytest", "node-spec", "playwright", "node-tap"]) {
  await test(`a later ${reporter} failure vetoes a transient signature`, () => {
    const log = failedStep(`npm error code ECONNRESET\n${fixture(`${reporter}-failure`)}`);
    const result = classifyFailure({ complete: true, logs: [log] });
    assert.equal(result.classification, "functional-defect");
    assert.deepEqual(result.signatures, []);
  });
}

await test("each pytest failure marker vetoes a transient signature on its own", () => {
  const markers = [
    ...fixture("pytest-failure").trimEnd().split("\n"),
    "FAILED tests/test_example.py - AssertionError: wrong result",
  ];
  for (const line of markers) {
    const log = failedStep(`npm error code ECONNRESET\n${line}`);
    assert.equal(
      classifyFailure({ complete: true, logs: [log] }).classification,
      "functional-defect",
      line,
    );
  }
});

for (const reporter of ["playwright-flaky", "npm-econnreset"]) {
  await test(`real ${reporter} output preserves a transient classification`, () => {
    const output = fixture(reporter);
    const log = failedStep(
      reporter === "npm-econnreset" ? output : `npm error code ECONNRESET\n${output}`,
    );
    const result = classifyFailure({ complete: true, logs: [log] });
    assert.equal(result.classification, "infrastructure");
    assert.deepEqual(result.signatures, ["npm-connection"]);
  });
}

for (const name of ["pytest-rerun", "pytest-rerun-native"]) {
  await test(`${name} traceback vetoes a transient even when the rerun passes`, () => {
    const log = failedStep(`npm error code ECONNRESET\n${fixture(name)}`);
    assert.equal(
      classifyFailure({ complete: true, logs: [log] }).classification,
      "functional-defect",
    );
  });
}

await test("reporter markers preserve every base failure veto in the fixture corpus", () => {
  const baseFailureMarker = /^\s*(?:AssertionError\b|not ok \d+\b|FAIL\s+|\d+ tests? failed\b)/u;
  const actionsPrefix = /^\uFEFF?(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?(?:##\[error\])?/u;
  for (const file of readdirSync(fixtures).filter((file) => file.endsWith(".log"))) {
    // Replay both full job logs and reporter excerpts as output of one failed step.
    const lines = fixture(file.slice(0, -4))
      .split(/\r?\n/u)
      .map((line) => line.replace(actionsPrefix, ""))
      .filter(
        (line) =>
          !line.startsWith("##[") &&
          line !== "Post job cleanup." &&
          line !== "Cleaning up orphan processes",
      );
    if (!lines.some((line) => baseFailureMarker.test(line))) continue;
    const log = failedStep(`npm error code ECONNRESET\n${lines.join("\n")}`);
    assert.equal(
      classifyFailure({ complete: true, logs: [log] }).classification,
      "functional-defect",
      file,
    );
  }
});

await test("stripping terminal controls preserves a raw assertion word boundary", () => {
  const log = failedStep("npm error code ECONNRESET\nAssertionError\x1b[0ms");
  assert.equal(
    classifyFailure({ complete: true, logs: [log] }).classification,
    "functional-defect",
  );
});

await test("terminal controls do not hide reporter failures", () => {
  const markers = [
    ["CSI with an intermediate byte", "\x1b[1 q  1 failed"],
    ["CSI with private parameters", "\x1b[<0;1;2M  1 failed"],
    ["8-bit CSI colors", "\u009b31mFAIL\u009b39m  a.test.ts"],
    ["ESC character set selection", "\x1b(B  1 failed"],
    ["8-bit OSC and string terminator", "\u009d8;;https://example.com/a\u009cFAIL  a.test.ts"],
    [
      "OSC hyperlink with a comma",
      "\x1b]8;;https://example.com/a,b\x07FAIL  a.test.ts\x1b]8;;\x07",
    ],
    ["OSC hyperlink with parentheses", "\x1b]8;;https://example.com/a(b)\x07FAIL  a.test.ts"],
    ["OSC hyperlink with a space", "\x1b]8;;https://example.com/a b\x07FAIL  a.test.ts"],
  ];
  for (const [name, marker] of markers) {
    const log = failedStep("npm error code ECONNRESET\n" + marker);
    assert.equal(
      classifyFailure({ complete: true, logs: [log] }).classification,
      "functional-defect",
      name,
    );
  }
});

for (const [name, line] of [
  ["unterminated CSI", "\u009b" + ";?".repeat(100_000)],
  ["unterminated 7-bit OSC", "\x1b]".repeat(100_000)],
  ["unterminated 8-bit OSC", "\u009d;".repeat(100_000)],
  ["unterminated ESC with intermediate bytes", "\x1b ".repeat(100_000)],
  [
    "Git RPC line with an embedded carriage return",
    "error: RPC failed; curl 28 " + "Timed out ".repeat(12_000) + "\rmore output",
  ],
]) {
  await test(`long ${name} stays within the classification CPU budget`, () => {
    const log = failedStep(`npm error code ECONNRESET\n${line}`);
    // Measure CPU time so scheduling delays on shared runners do not count against the budget.
    const start = process.cpuUsage();
    const result = classifyFailure({ complete: true, logs: [log] });
    const { user, system } = process.cpuUsage(start);
    assert.equal(result.classification, "infrastructure");
    assert.deepEqual(result.signatures, ["npm-connection"]);
    assert.ok(user + system < 200_000, "Classify the log in under 200 ms of CPU time.");
  });
}

await test("passing summaries and unrelated failure text preserve a transient classification", () => {
  const log = failedStep(
    [
      "npm error code ECONNRESET",
      "ℹ fail 0",
      "✖ Download failed",
      "  1 passed",
      "  0 failed",
      "  1 failed to download a package",
      "FAILED to contact the registry",
      "FAILED - RETRYING: [::1]: Wait for registry (3 retries left).",
      "========================= 1 passed in 0.01s ==========================",
    ].join("\n"),
  );
  const result = classifyFailure({ complete: true, logs: [log] });
  assert.equal(result.classification, "infrastructure");
  assert.deepEqual(result.signatures, ["npm-connection"]);
});

await test("log-only samples cannot ignore a final step with no conclusion marker", () => {
  const log =
    failedStep("npm error code ECONNRESET") +
    "##[group]Run tests\n##[endgroup]\nAssertionError: wrong result\n";
  assert.equal(
    classifyFailure({ complete: true, logs: [log] }).classification,
    "functional-defect",
  );
});

// Each case lists the source, the expected testId capture indices and an input
// whose match V8's match.groups must agree with.
const groupCases = [
  [String.raw`^(?<testId>\S+)$`, [1], "a/b.test.ts"],
  [String.raw`^(a)(?:b)(?<testId>c)$`, [2], "abc"],
  [String.raw`^\((?<testId>x)\)$`, [1], "(x)"],
  [String.raw`^\\(?<testId>x)$`, [1], "\\x"],
  [String.raw`^[(](?<testId>x)$`, [1], "(x"],
  [String.raw`^[\]()](?<testId>x)$`, [1], ")x"],
  [String.raw`^(?<=^)(?<!y)(?<testId>x)$`, [1], "x"],
  [String.raw`^(?=a)(?!b)(?<other>a)(?<testId>x)$`, [2], "ax"],
  [String.raw`^(?<testIdX>a)(?<testId>b)$`, [2], "ab"],
  [String.raw`^(?<testId>a)\k<testId>$`, [1], "aa"],
  [String.raw`^(a(b(c)))(?<testId>d)$`, [4], "abcd"],
  [String.raw`^(?:a (?<testId>\S+)|b (?<testId>\S+))$`, [1, 2], "b second"],
] as const;

for (const [source, indices, input] of groupCases) {
  await test(`finds testId capture indices in ${source}`, () => {
    assert.deepEqual(findNamedGroupIndices(source, "testId"), indices);
    const match = new RegExp(source, "u").exec(input);
    assert.ok(match !== null);
    const picked = indices.map((index) => match[index]).find((value) => value !== undefined);
    assert.equal(picked, match.groups?.testId);
  });
}

await test("the testId scanner skips modifiers and v-flag nested classes", () => {
  assert.deepEqual(findNamedGroupIndices(String.raw`(?i:a)(?-i:b)(?<testId>c)`, "testId"), [1]);
  const nested = String.raw`^[[a][\(\]]](x)(?<testId>y)$`;
  assert.deepEqual(findNamedGroupIndices(nested, "testId"), [2]);
  assert.equal(new RegExp(nested, "v").exec("(xy")?.groups?.testId, "y");
  const vSignature = {
    id: "nested",
    classification: "intermittent-test",
    pattern: new RegExp(String.raw`^F [[a]--[b]]:(?<testId>\S+)$`, "v"),
  } as const;
  const log = failedStep("F a:x.test.ts");
  assert.deepEqual(classifyFailure({ complete: true, logs: [log] }, [vSignature]).testIds, [
    "x.test.ts",
  ]);
  assert.deepEqual(findNamedGroupIndices(String.raw`(?<other>a)`, "testId"), []);
  assert.deepEqual(findNamedGroupIndices("trailing\\", "testId"), []);
});

// A scanner that rescanned from each paren would take minutes on this source.
await test("the testId scanner handles long sources in one pass", () => {
  const source = "\\(".repeat(200_000) + "[(]" + "(?<testId>x)";
  assert.deepEqual(findNamedGroupIndices(source, "testId"), [1]);
});

await test("consumer testId groups resolve by capture index", () => {
  const signatures = parseSignatures([
    {
      id: "flaky-retry",
      classification: "intermittent-test",
      pattern: String.raw`^(\(retry\)) [[(]flaky[\])] (?<=\] )(?<testId>\S+) passed on retry$`,
    },
  ]);
  const log = failedStep("(retry) [flaky] tests/cart.test.ts::loads-cart passed on retry");
  assert.deepEqual(classifyFailure({ complete: true, logs: [log] }, signatures), {
    classification: "intermittent-test",
    complete: true,
    signatures: ["flaky-retry"],
    testIds: ["tests/cart.test.ts::loads-cart"],
    summary: "CI failure: intermittent-test (1 matching signatures, 1 test IDs).",
  });

  // ES2025 duplicate named groups: only the participating alternative is defined.
  const duplicate = String.raw`^FLAKY (?:a (?<testId>\S+)|b (?<testId>\S+))$`;
  const alternatives = parseSignatures([
    { id: "flaky-alt", classification: "intermittent-test", pattern: duplicate },
  ]);
  const logs = [failedStep("FLAKY a first.test.ts\nFLAKY b second.test.ts")];
  assert.deepEqual(classifyFailure({ complete: true, logs }, alternatives).testIds, [
    "first.test.ts",
    "second.test.ts",
  ]);
});

await test("a consumer intermittent signature without testId never classifies", () => {
  const signatures = parseSignatures([
    { id: "no-id", classification: "intermittent-test", pattern: String.raw`^FLAKY (\S+)$` },
  ]);
  const result = classifyFailure({ complete: true, logs: [failedStep("FLAKY x")] }, signatures);
  assert.equal(result.classification, "functional-defect");
});

await test("Actions diagnostics require a failed step and preserve functional vetoes", () => {
  for (const line of [
    "Failed to resolve action download info",
    "HTTP request timed out",
    "Failed to resolve action download info. The HTTP request timed out after 00:01:40.",
  ]) {
    const classify = (output: string) =>
      classifyFailure({ complete: true, logs: [failedStep(output)] }).classification;
    assert.equal(classify(line), "infrastructure");
    for (const other of [
      "+ " + line,
      "  " + line,
      JSON.stringify(line),
      line + "\nAssertionError: mismatch",
      line + "\nFAILED a.py::test",
    ])
      assert.equal(classify(other), "functional-defect");
  }
});
