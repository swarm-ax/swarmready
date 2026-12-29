import assert from "node:assert/strict";
import { test } from "node:test";

import { ToolError } from "../shared/output.ts";
import {
  buildListenArgs,
  DEFAULT_LIVE_MERGED_TIMEOUT_MS,
  DEFAULT_LIVE_MERGED_TIMEOUT_RAW,
  headMatches,
  nextTimeoutDuration,
  parseDuration,
  parsePrEventFilterArgs,
  parsePrUrl,
  PR_EVENT_TYPES,
} from "./args.ts";

void test("parsePrUrl accepts canonical github.com pull URLs and normalizes trailing slash", () => {
  assert.deepEqual(parsePrUrl("https://github.com/example-org/example.repo/pull/42"), {
    owner: "example-org",
    repo: "example.repo",
    number: 42,
    url: "https://github.com/example-org/example.repo/pull/42",
  });
  assert.deepEqual(parsePrUrl("https://github.com/octocat/hello-world/pull/1/"), {
    owner: "octocat",
    repo: "hello-world",
    number: 1,
    url: "https://github.com/octocat/hello-world/pull/1",
  });
});

void test("parsePrUrl rejects GHES/GHE.com hosts with PR_EVENT_FILTER_UNSUPPORTED_HOST and action line", () => {
  for (const hostUrl of [
    "https://ghe.example.com/owner/repo/pull/1",
    "https://my-org.ghe.com/owner/repo/pull/19",
  ]) {
    assert.throws(
      () => parsePrUrl(hostUrl),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, "PR_EVENT_FILTER_UNSUPPORTED_HOST");
        assert.match(error.nextAction, /^action: /u);
        assert.match(error.nextAction, /--stdin/u);
        assert.ok(!/[<>]/u.test(error.nextAction));
        return true;
      },
    );
  }
});

void test("parsePrUrl rejects malformed and credentialed URLs without echoing secrets", () => {
  const invalidUrls = [
    "",
    "http://github.com/owner/repo/pull/1",
    "https://github.com/owner/repo/issues/1",
    "https://github.com/owner/repo/pull/0",
    "https://github.com/owner/repo/pull/1/files",
    "https://github.com/owner/repo/pull/1?w=1",
    "https://github.com/owner/repo/pull/1#discussion",
    "https://github.com/owner/../pull/1",
    ["https://user:s3cret", "github.com/owner/repo/pull/1"].join("@"),
  ];
  for (const candidate of invalidUrls) {
    assert.throws(
      () => parsePrUrl(candidate),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.equal(error.code, "PR_EVENT_FILTER_USAGE");
        assert.match(error.nextAction, /^action: /u);
        assert.ok(!error.message.includes("s3cret"));
        assert.ok(!error.nextAction.includes("s3cret"));
        assert.ok(!/[<>]/u.test(error.nextAction));
        return true;
      },
    );
  }
});

void test("parseDuration and nextTimeoutDuration handle seconds, Go durations, and concrete doubling", () => {
  assert.deepEqual(parseDuration("30"), { ms: 30_000, ghArg: "30s" });
  assert.deepEqual(parseDuration("30s"), { ms: 30_000, ghArg: "30s" });
  assert.deepEqual(parseDuration("10m"), { ms: 600_000, ghArg: "10m" });
  assert.deepEqual(parseDuration("1h30m"), { ms: 5_400_000, ghArg: "1h30m" });
  assert.deepEqual(parseDuration("500ms"), { ms: 500, ghArg: "500ms" });
  assert.deepEqual(parseDuration("1.5s"), { ms: 1_500, ghArg: "1.5s" });

  assert.equal(nextTimeoutDuration(undefined), "60m");
  assert.equal(nextTimeoutDuration(30_000), "1m");
  assert.equal(nextTimeoutDuration(600_000), "20m");
  assert.equal(nextTimeoutDuration(DEFAULT_LIVE_MERGED_TIMEOUT_MS), "1h");
  assert.equal(nextTimeoutDuration(20 * 3_600_000), "24h");
});

void test("parseDuration rejects zero, negative, malformed, and overflowing values", () => {
  for (const bad of ["", "0", "0s", "-5s", "10d", "abc", "9999999999s", "1000h"]) {
    assert.throws(
      () => parseDuration(bad),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "PR_EVENT_FILTER_USAGE" &&
        error.nextAction.startsWith("action: "),
    );
  }
});

void test("headMatches supports exact SHAs and unambiguous prefixes case-insensitively", () => {
  const full = "03fc1a6402db3246bae14324b0db9daeef7855ac";
  assert.equal(headMatches(full, full), true);
  assert.equal(headMatches(full.toUpperCase(), full), true);
  assert.equal(headMatches("03fc1a6", full), true);
  assert.equal(headMatches("03fc1a7", full), false);
  assert.equal(headMatches(full + "0", full), false);
  assert.equal(headMatches("", full), false);
});

void test("parsePrEventFilterArgs applies 30m default safety timeout for live merged mode and requires --pr for stdin checks", () => {
  const liveMerged = parsePrEventFilterArgs([
    "--pr",
    "https://github.com/octocat/hello-world/pull/7",
  ]);
  assert.equal(liveMerged.mode, "live");
  assert.equal(liveMerged.until, "merged");
  assert.equal(liveMerged.timeoutMs, DEFAULT_LIVE_MERGED_TIMEOUT_MS);
  assert.equal(liveMerged.timeoutRaw, DEFAULT_LIVE_MERGED_TIMEOUT_RAW);
  assert.ok(liveMerged.pr !== undefined);
  assert.deepEqual(buildListenArgs(liveMerged.pr, liveMerged.timeoutRaw), [
    "event",
    "listen",
    "--resource",
    "https://github.com/octocat/hello-world/pull/7",
    "--follow",
    "--event",
    PR_EVENT_TYPES.join(","),
    "--timeout",
    "30m",
  ]);

  const liveChecks = parsePrEventFilterArgs([
    "--pr",
    "https://github.com/octocat/hello-world/pull/7",
    "--until",
    "checks",
  ]);
  assert.equal(liveChecks.timeoutMs, undefined);
  assert.equal(liveChecks.timeoutRaw, undefined);

  const stdinMinimal = parsePrEventFilterArgs(["--stdin"]);
  assert.equal(stdinMinimal.mode, "stdin");
  assert.equal(stdinMinimal.pr, undefined);
  assert.equal(stdinMinimal.until, "merged");
  assert.equal(stdinMinimal.timeoutMs, undefined);

  const inputDashChecksWithPr = parsePrEventFilterArgs([
    "--input",
    "-",
    "--pr",
    "https://github.com/octocat/hello-world/pull/7",
    "--until",
    "checks",
    "--head",
    "ABCDEF1234",
    "--timeout",
    "10m",
  ]);
  assert.equal(inputDashChecksWithPr.mode, "stdin");
  assert.equal(inputDashChecksWithPr.until, "checks");
  assert.equal(inputDashChecksWithPr.head, "abcdef1234");
  assert.equal(inputDashChecksWithPr.timeoutMs, 600_000);
  assert.equal(inputDashChecksWithPr.timeoutRaw, "10m");

  // F3: --stdin --until checks without --pr fails fast with action: line
  assert.throws(
    () => parsePrEventFilterArgs(["--stdin", "--until", "checks"]),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === "PR_EVENT_FILTER_USAGE" &&
      error.nextAction.startsWith("action: ") &&
      error.nextAction.includes("--pr "),
  );
});

void test("parsePrEventFilterArgs rejects missing, conflicting, duplicate, and unknown flags", () => {
  const pr = "https://github.com/octocat/hello-world/pull/7";
  const cases: readonly (readonly string[])[] = [
    [],
    ["--pr"],
    ["--input", "events.jsonl"],
    ["--stdin", "--input", "-"],
    ["--stdin", "--stdin"],
    ["--input", "-", "--input", "-"],
    ["--stdin", "--until", "checks"],
    ["--input", "-", "--until", "checks"],
    ["--pr", pr, "--until", "approved"],
    ["--pr", pr, "--head", "abc"],
    ["--pr", pr, "--head", "zzzzzzz"],
    ["--pr", pr, "--timeout", "0s"],
    ["--pr", pr, "--pr", pr],
    ["--pr", pr, "--until", "checks", "--until", "merged"],
    ["--pr", pr, "--head", "abcdef1", "--head", "abcdef2"],
    ["--pr", pr, "--timeout", "10s", "--timeout", "20s"],
    ["--pr", pr, "--unknown", "1"],
    ["--pr", pr, "positional"],
    ["--pr", pr, "--"],
  ];
  for (const argv of cases) {
    assert.throws(
      () => parsePrEventFilterArgs(argv),
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === "PR_EVENT_FILTER_USAGE" &&
        error.nextAction.startsWith("action: ") &&
        !/[<>]/u.test(error.nextAction),
      `Expected PR_EVENT_FILTER_USAGE for ${JSON.stringify(argv)}`,
    );
  }
});
