import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, test } from "node:test";

import { runCommand, runCommandAsync } from "../../../tools/git.ts";

// The smoke only runs on macOS in CI. Run it here against a stub launcher to
// pin which observations it retries (#809).
type Answer = {
  row: Record<string, unknown>;
  ok?: boolean;
  error?: unknown;
  status?: number;
  stderr?: string;
  stdout?: string;
};

const changed = [{ processStatus: "sample" }, { processStatus: "changed" }];
const keep = (row: Record<string, unknown> = {}): Answer => ({
  row: {
    verdict: "keep",
    reason: "unknown-checkout-process",
    mutated: false,
    process_visibility: "same-uid-visible",
    process_evidence: changed,
    exclusions: "SIP/TCC",
    ...row,
  },
});
const held = keep({ reason: "checkout-process", process_evidence: [{ processStatus: "active" }] });
const retired = keep({
  verdict: "retired",
  reason: "retired",
  mutated: true,
  process_evidence: [{ mount: "sample", sameUid: 1 }],
});

// Answers the fixed refusals itself and takes each real observation from the queue.
const stub = `
const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2), base = process.cwd();
const value = (flag) => args[args.indexOf(flag) + 1];
const reply = (row, override = {}) => {
  const ok =
    override.ok ??
    ["retired", "checkout-process", "primary-checkout", "unknown-checkout-process"].includes(
      row.reason,
    );
  const error = Object.hasOwn(override, "error")
    ? override.error
    : ok
      ? null
      : { code: "WORKTREE_ACTION_REQUIRED", message: "Action required.", nextAction: "retry" };
  const status = override.status ?? (ok ? 0 : 1);
  console.log(JSON.stringify({ ok, data: [row], error }));
  process.exitCode = status;
};
const unsupported = { verdict: "keep", reason: "platform-unsupported" };
if (!require("node:fs").existsSync(value("--path")) || !args.includes("--apply") || args.filter(arg => arg === "--path").length !== 1) {
  reply(unsupported);
} else if (value("--path") === base + "/repo") {
  reply({ path: base + "/repo", verdict: "keep", reason: "primary-checkout", process_evidence: [] });
} else if (args.includes("--config")) {
  reply({
    ...unsupported,
    message: "Native macOS retirement cannot run project release hooks. Keep the checkout and inspect its resources.",
    next: "git -C " + base + "/repo worktree list --porcelain",
  });
} else if (args.includes("--discard-evidence") || !args.includes("--process-visibility") ||
    !value("--user-config").endsWith("/owner.json")) {
  reply(unsupported);
} else {
  const queue = JSON.parse(readFileSync(process.env.SMOKE_QUEUE, "utf8"));
  const { row, stderr, stdout, ...override } = queue.shift();
  writeFileSync(process.env.SMOKE_QUEUE, JSON.stringify(queue));
  appendFileSync(process.env.SMOKE_QUEUE + ".calls", ".");
  if (row.reason === "retired")
    execFileSync("git", ["-C", base + "/repo", "worktree", "remove", "--force", value("--path")]);
  if (stderr) console.error(stderr);
  if (stdout) { console.log(stdout); process.exitCode = 1; } else reply(row, override);
}
`;

async function smoke(answers: Answer[]) {
  const dir = mkdtempSync(join(tmpdir(), "darwin-retire-smoke-"));
  try {
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, "stub.cjs"), stub);
    const launcher = join(bin, "swarmready");
    writeFileSync(launcher, `#!/bin/sh\nexec '${process.execPath}' '${dir}/stub.cjs' "$@"\n`);
    chmodSync(launcher, 0o755);
    const queue = join(dir, "queue.json");
    writeFileSync(queue, JSON.stringify(answers));
    for (const args of [
      ["init", "-q", "-b", "main", "repo"],
      ["-C", "repo", "-c", "user.name=T", "-c", "user.email=test@localhost"].concat([
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
      ]),
    ]) {
      const git = runCommand("git", args, dir);
      assert.equal(git.status, 0, git.stderr);
    }
    const result = await runCommandAsync(
      "env",
      [
        `PATH=${dirname(process.execPath)}${delimiter}${process.env["PATH"]}`,
        `SMOKE_QUEUE=${queue}`,
        "sh",
        join(import.meta.dirname, "darwin-retire-smoke.sh"),
      ],
      dir,
      60_000,
    );
    return {
      ...result,
      calls: readFileSync(queue + ".calls", "utf8").length,
      retries: result.stderr.split("\n").filter((line) => line.includes("retrying after")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void describe("darwin retire smoke retries", { concurrency: true }, () => {
  for (const reason of ["unknown-checkout-process", "remove-failed"])
    void test(`retries a ${reason} keep with changed processes`, async () => {
      const flake = keep({ reason });
      const result = await smoke([flake, held, flake, retired]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.calls, 4);
      assert.equal(result.retries.length, 2, result.stderr);
      assert.match(result.retries[0] ?? "", new RegExp(`attempt 1/4, reason=${reason} .*changed`));
    });

  const failures: [string, Answer][] = [
    ["unknown-checkout-process with ok: false", { ...keep(), ok: false, status: 0 }],
    ["unknown-checkout-process with status: 1", { ...keep(), ok: true, status: 1 }],
    ["unknown-checkout-process with ok: false and status: 1", { ...keep(), ok: false, status: 1 }],
    [
      "unknown-checkout-process with non-null error",
      { ...keep(), ok: true, status: 0, error: { code: "WORKTREE_ACTION_REQUIRED" } },
    ],
    ["remove-failed with ok: true", { ...keep({ reason: "remove-failed" }), ok: true, status: 1 }],
    [
      "remove-failed with status: 0",
      { ...keep({ reason: "remove-failed" }), ok: false, status: 0 },
    ],
    [
      "remove-failed with ok: true and status: 0",
      { ...keep({ reason: "remove-failed" }), ok: true, status: 0 },
    ],
    ["active evidence", keep({ process_evidence: [{ processStatus: "active" }, ...changed] })],
    ["mutation", keep({ mutated: true })],
    ["another reason", keep({ reason: "recent-activity" })],
    ["stable processes", keep({ process_evidence: [{ processStatus: "sample" }] })],
    ["another visibility", keep({ process_visibility: "strict" })],
    ["missing exclusions", keep({ exclusions: "" })],
    ["stderr", { ...keep(), stderr: "boom" }],
    ["invalid JSON", { ...keep(), stdout: "{" }],
  ];
  for (const [name, answer] of failures)
    void test(`fails at once on ${name}`, async () => {
      const result = await smoke([answer, held, retired]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.calls, 1, result.stderr);
      assert.deepEqual(result.retries, []);
    });

  void test("fails after four transient keeps", async () => {
    const result = await smoke([held, ...Array.from({ length: 5 }, () => keep())]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.calls, 5);
    assert.equal(result.retries.length, 3, result.stderr);
  });
});
