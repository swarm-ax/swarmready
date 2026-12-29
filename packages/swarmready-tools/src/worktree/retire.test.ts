import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { contract, reasonExit } from "./contract.ts";
import { missingSeam, noopStallWitness, platformSeams } from "./platform.ts";
import { checkExplicitOrphanJournal } from "./recovery.ts";
import { buildBulkApplyCommand, buildSinglePathRetry, parseRetireArgs } from "./retire-run.ts";
import { nodeVariable, retire, type RetireEnvironment } from "./retire.ts";

const linuxNode: RetireEnvironment = {
  platform: "linux",
  runtime: { argv0: "/usr/bin/node", versions: { node: "26.15.0" } },
  execPath: "/usr/bin/node",
  cwd: "/work",
  script: "/pkg/dist/cli.js",
};
const native = {
  ...linuxNode,
  runtime: { argv0: "scriptc", versions: { node: "26.15.0" } },
  execPath: "/pkg-native/bin/swarmready",
  script: undefined,
};
const inventoryNext = "swarmready worktree inventory --repo-dir '/repo a' --json";

void test("macOS keeps with platform-unsupported before any runtime check", async () => {
  for (const runtime of [
    linuxNode,
    native,
    { ...linuxNode, runtime: { argv0: "bun", versions: { bun: "1.4.3" } } },
  ]) {
    const res = await retire(["--repo-dir", "/repo a", "--unknown"], true, {
      ...runtime,
      platform: "darwin",
    });
    const row = res.rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.reason, "platform-unsupported");
    assert.match(row.message ?? "", /evidence discard and missing-admin cleanup/u);
    assert.equal(row.next, inventoryNext);
    assert.equal(reasonExit(row.reason), 1);
  }
  const seams = platformSeams("darwin");
  assert.equal(missingSeam(seams), "platform-unsupported");
  assert.equal(missingSeam(platformSeams("linux")), undefined);
});

void test("inventory's no-op stall witness never blocks", async () => {
  assert.equal(await noopStallWitness.probeStalled("repo"), "clear");
  assert.equal(await noopStallWitness.wrapHelper("repo", () => Promise.resolve(7)), 7);
  await noopStallWitness.handleTimeout("repo");
  await noopStallWitness.gcStaleActive("repo");
});

void test("Linux native retirement reaches argument validation without Node", async () => {
  await assert.rejects(() => retire(["--apply"], true, native), { code: "WORKTREE_USAGE" });
});

void test("Bun, Deno and old Node.js keep with a non-looping next", async () => {
  const runtimes = [
    [{ argv0: "/usr/bin/node", versions: { node: "24.3.0", bun: "1.4.3" } }, "Bun 1.4.3"],
    [{ argv0: "/usr/bin/deno", versions: { node: "24.2.0", deno: "2.5.0" } }, "Deno 2.5.0"],
    [{ argv0: "/usr/bin/node", versions: { node: "22.16.0" } }, "Node.js 22.16.0"],
  ] as const;
  for (const [runtime, name] of runtimes) {
    const row = (await retire(["--repo-dir", "/repo a"], true, { ...linuxNode, runtime })).rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.reason, "runtime-unsupported");
    assert.ok((row.message ?? "").includes("found " + name + " at /usr/bin/node."), row.message);
    assert.equal(
      row.next,
      nodeVariable + " /pkg/dist/cli.js worktree retire --repo-dir '/repo a' --json",
    );
    assert.ok(!/^(?:node|bun|swarmready) /u.test(row.next));
  }
});

void test("supported Linux Node.js reaches discovery and fails closed on non-repo directory", async (t) => {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const stateDir = mkdtempSync(join(base, "retire-test-state-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const row = (
    await retire(["--repo-dir", "/no-such-repo-a"], true, {
      ...linuxNode,
      env: { ...process.env, XDG_STATE_HOME: stateDir },
    })
  ).rows[0];
  assert.ok(row !== undefined);
  assert.equal(row.reason, "discovery-failed");
  assert.equal(row.next, "git -C /no-such-repo-a worktree list --porcelain");
  assert.ok(contract().retire.reasons.includes(row.reason));
  assert.equal(reasonExit(row.reason), 1);
});

void test("retire flag errors exit 2 after the platform and runtime checks", async () => {
  for (const args of [
    ["--apply"],
    ["--branch", "feat", "--path", "/x"],
    ["--branch", "feat", "--apply", "--path", "/x"],
    ["--repo-dir"],
    ["--repo-dir", ""],
    ["--repo-dir", "a", "--repo-dir", "b"],
    ["--repo-dir", "--json"],
    ["--mode", "invalid"],
    ["--commit-timeout-ms", "0"],
  ])
    await assert.rejects(
      () => retire(args, true, linuxNode),
      { code: "WORKTREE_USAGE" },
      args.join(" "),
    );
});

void test("retire process visibility defaults to strict and accepts one explicit value", () => {
  assert.equal(parseRetireArgs([], "/work", "linux").processVisibility, "strict");
  assert.equal(
    parseRetireArgs(["--process-visibility", "strict"], "/work", "linux").processVisibility,
    "strict",
  );
  assert.equal(
    parseRetireArgs(["--process-visibility", "same-uid-visible"], "/work", "darwin")
      .processVisibility,
    "same-uid-visible",
  );
  for (const args of [
    ["--process-visibility"],
    ["--process-visibility", "auto"],
    ["--process-visibility", "strict", "--process-visibility", "same-uid-visible"],
  ])
    assert.throws(() => parseRetireArgs(args, "/work", "darwin"), { code: "WORKTREE_USAGE" });
});

void test("retire retries and bulk apply preserve only explicit scoped consent", () => {
  for (const args of [[], ["--process-visibility", "same-uid-visible"]]) {
    const parsed = parseRetireArgs(args, "/repo", "darwin");
    for (const command of [
      buildSinglePathRetry(parsed, parsed.options, "/tree", undefined, parsed.commitTimeoutMs),
      buildBulkApplyCommand(parsed, parsed.options, ["/tree"], undefined, parsed.commitTimeoutMs),
    ]) {
      assert.deepEqual(
        command.match(/--process-visibility \S+/gu) ?? [],
        args.length ? [args.join(" ")] : [],
      );
    }
  }
  assert.throws(() => parseRetireArgs(["--process-visibility", "auto"], "/repo", "darwin"), {
    nextAction: /--process-visibility same-uid-visible/u,
  });
});

void test("an orphan inspection timeout retries with the caller's scoped command", async () => {
  const parsed = parseRetireArgs(["--process-visibility", "same-uid-visible"], "/repo", "darwin");
  const result = await checkExplicitOrphanJournal({
    repo: "/repo",
    commonBytes: Buffer.from("/repo/.git"),
    rawTargetBytes: Buffer.from("/tree"),
    canonicalizeTarget: () => Promise.reject(new Error("timeout")),
    singlePathRetry: (path) =>
      buildSinglePathRetry(parsed, parsed.options, path, undefined, parsed.commitTimeoutMs),
  });
  assert.equal(result.outcome, "inspection-timeout");
  assert.match(result.next, /--apply --path \/tree --process-visibility same-uid-visible/u);
});

void test("the repository is found after boolean flags and never after --", async () => {
  const darwin = { ...linuxNode, platform: "darwin" as const };
  for (const args of [
    ["--apply", "--repo-dir", "/repo a"],
    ["--apply", "--path", "/x", "--repo-dir", "/repo a", "--repo-dir", "/other"],
    ["--mode", "auto", "--dry", "--repo-dir", "/repo a"],
  ])
    assert.equal((await retire(args, true, darwin)).rows[0]?.next, inventoryNext, args.join(" "));
  for (const args of [
    ["--", "--repo-dir", "/repo a"],
    ["--apply", "--repo-dir", "--json"],
  ])
    assert.equal(
      (await retire(args, true, darwin)).rows[0]?.next,
      "swarmready worktree inventory --repo-dir /work --json",
      args.join(" "),
    );
});

void test("retire rejects mismatched or unavailable seams before parsing", async () => {
  const linux = platformSeams("linux");
  const darwin = platformSeams("darwin");
  for (const [platform, seams, reason] of [
    ["linux", darwin, "platform-unsupported"],
    ["darwin", { ...linux, platform: "darwin" }, "platform-unsupported"],
    [
      "linux",
      { ...linux, processMount: { supported: false, reason: "retire-unavailable" } },
      "retire-unavailable",
    ],
  ] as const) {
    const result = await retire(
      ["--repo-dir", "/repo a", "--unknown"],
      true,
      { ...linuxNode, platform },
      { seams },
    );
    const row = result.rows[0];
    assert.equal(row?.reason, reason);
    assert.equal(row.verdict, "keep");
    assert.ok(row.message !== undefined && row.message.length > 0);
    assert.equal(row.next, inventoryNext);
  }
});
