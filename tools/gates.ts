import { rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, stat, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseOptions, printReport, reportCliError } from "./diagnostic.ts";
import { killActiveCommandGroups, repositoryRoot, runCommandAsync } from "./git.ts";

let activeLogDir: string | undefined;
const cheapGates = ["format:check", "lint", "check"];
const fastGates = [...cheapGates, "check:native", "release-fragments"];
const fragmentArgs = ["--base", "origin/main"];
const lineLimit = 40;
const gateOutputLimit = 4 * 1024 * 1024;
const logPrefix = "swarmready-gates-";
const logLifetime = 24 * 60 * 60 * 1000;

async function cleanLogs(temp: string) {
  const cutoff = Date.now() - logLifetime;
  const entries = await readdir(temp, { withFileTypes: true });
  await Promise.allSettled(
    entries
      .filter(
        (entry) => entry.isDirectory() && /^swarmready-gates-[a-zA-Z0-9]{6}$/u.test(entry.name),
      )
      .map(async ({ name }) => {
        const directory = path.join(temp, name);
        if ((await stat(directory)).mtimeMs < cutoff)
          await rm(directory, { recursive: true, force: true });
      }),
  );
}

function failureDetails(check: string, stdout: string, stderr: string) {
  const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
  let lineCount = output === "" ? 0 : 1;
  let start = 0;
  for (let index = output.length - 1; index >= 0; index--) {
    if (output[index] !== "\n") continue;
    lineCount++;
    if (lineCount === lineLimit + 1) start = index + 1;
  }
  let details = output === "" ? [] : output.slice(start).split(/\r?\n/u);
  if (check === "test" && lineCount > lineLimit) {
    const summary = details.findLastIndex((line) => line.startsWith("✖ failing tests:"));
    if (summary >= 0) details = details.slice(summary);
  }
  return { output, details, truncated: lineCount - details.length };
}

async function main(): Promise<void> {
  const { values } = parseOptions(
    { options: { json: { type: "boolean" }, fast: { type: "boolean" } } },
    "pnpm --silent gates [--json] [--fast]",
  );
  const json = values.json === true;
  const fast = values.fast === true;
  const timeout = Number(process.env.SWARMREADY_GATE_TIMEOUT_MS ?? 10 * 60 * 1000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    throw new Error("Set SWARMREADY_GATE_TIMEOUT_MS to an integer from 1 to 2147483647.");
  const started = performance.now();
  const root = repositoryRoot();
  const temp =
    (process.env.SWARMREADY_TEST_TMPDIR === "" ? undefined : process.env.SWARMREADY_TEST_TMPDIR) ??
    os.tmpdir();
  await cleanLogs(temp).catch(() => {});
  const run = async (check: string, env: string[] = []) => ({
    check,
    ...(await runCommandAsync(
      env.length === 0 ? "pnpm" : "env",
      [
        ...env,
        "pnpm",
        "--silent",
        "run",
        check,
        ...(check === "release-fragments" ? fragmentArgs : []),
      ].slice(env.length === 0 ? 1 : 0),
      root,
      {
        timeout,
        maxBufferBytes: gateOutputLimit,
      },
    )),
  });

  const checks = fast ? fastGates : cheapGates;
  const results = await Promise.all(checks.map((check) => run(check)));
  let logDir: string | undefined;
  if (!fast && results.every(({ status }) => status === 0)) {
    logDir = await mkdtemp(path.join(temp, logPrefix));
    activeLogDir = logDir;
    const reporter = fileURLToPath(new URL("./gates-reporter.ts", import.meta.url));
    const previous = process.env.NODE_OPTIONS ?? "";
    const options = [
      previous,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      `--test-reporter=${JSON.stringify(reporter)}`,
      `--test-reporter-destination=${JSON.stringify(path.join(logDir, "test-failures.log"))}`,
      `--import=${JSON.stringify(reporter)}`,
    ]
      .filter(Boolean)
      .join(" ");
    results.push(
      await run("test", [
        "-u",
        "NODE_TEST_CONTEXT",
        `NODE_OPTIONS=${options}`,
        `SWARMREADY_GATE_NODE_OPTIONS=${previous}`,
      ]),
    );
  }
  const lint = results.find(({ check, status }) => check === "lint" && status === 0);
  const advisories =
    lint?.stderr
      .split(/\r?\n/u)
      .filter((line) => /(?:^|: )swarmready-check\(line-headroom\): /u.test(line)) ?? [];
  if (!fast) for (const advisory of advisories) console.error(advisory);
  const exitCode = await reportResults(results, temp, timeout, { json, logDir, fast });
  if (exitCode === 0 && logDir !== undefined) await rm(logDir, { recursive: true, force: true });
  if (!fast && !json && exitCode === 0) {
    console.log(
      `swarmready-check(gates): passed (${((performance.now() - started) / 1000).toFixed(2)}s)`,
    );
  }
  process.exitCode = exitCode;
}

async function reportResults(
  results: ({ check: string } & Awaited<ReturnType<typeof runCommandAsync>>)[],
  temp: string,
  timeout: number,
  options: { json: boolean; logDir: string | undefined; fast: boolean },
): Promise<number> {
  const { json } = options;
  let { logDir } = options;
  let exitCode = 0;
  const commands: string[] = [];
  for (const { check, status, stdout, stderr, executionError, timedOut } of results) {
    if (status === 0) {
      if (json) printReport({ check, severity: "ok" }, json);
      if (!options.fast && check === "check" && stderr.trim() !== "")
        console.error(stderr.trimEnd());
      continue;
    }

    exitCode = Math.max(exitCode, executionError ? 2 : 1);
    const rerun =
      check === "release-fragments" ? `pnpm ${check} ${fragmentArgs.join(" ")}` : `pnpm ${check}`;
    if (timedOut) {
      printReport(
        {
          check,
          severity: "error",
          problem: `Timed out after ${timeout} ms. Investigate the stalled command with ${rerun}.`,
          ...(json ? { next: rerun } : {}),
        },
        json,
      );
      continue;
    }
    const { output, details, truncated } = failureDetails(check, stdout, stderr);
    details.unshift(...(await testFailures(check, logDir)));
    let log: string | undefined;
    if (truncated > 0) {
      logDir ??= await mkdtemp(path.join(temp, logPrefix));
      log = path.join(logDir, `${check.replaceAll(":", "-")}.log`);
      await writeFile(log, output);
    }
    const next = check === "format:check" && !executionError ? "pnpm format" : rerun;
    commands.push(next);
    printReport(
      {
        check,
        severity: "error",
        problem: "failed",
        details,
        truncated,
        ...(log === undefined ? {} : { log }),
        ...(json ? { next } : {}),
      },
      json,
    );
  }
  if (!options.fast && results.length === cheapGates.length)
    printReport(
      { check: "test", severity: "skipped", problem: "skipped because a prerequisite gate failed" },
      json,
    );
  if (!json && commands.length > 0) console.error(`Next: ${commands.join("; ")}`);
  return exitCode;
}

async function testFailures(check: string, logDir: string | undefined): Promise<string[]> {
  if (check !== "test" || logDir === undefined) return [];
  const failures = await readFile(path.join(logDir, "test-failures.log"), "utf8").catch(() => "");
  return failures === "" ? [] : failures.trimEnd().split("\n");
}

if (import.meta.main) {
  const stop = (exitCode: number) => {
    killActiveCommandGroups();
    if (activeLogDir !== undefined) rmSync(activeLogDir, { recursive: true, force: true });
    // An escaped descendant may still hold the pipes open after the signal.
    process.exit(exitCode);
  };
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  const hangup = () => stop(129);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  try {
    await main().catch((error: unknown) => reportCliError("gates", error));
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
  }
}
