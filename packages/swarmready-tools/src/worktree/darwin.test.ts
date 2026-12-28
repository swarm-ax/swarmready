import assert from "node:assert/strict";
import { test } from "node:test";

import { launchWithinDeadline } from "./darwin-launch.ts";
import { darwinBudget, createDarwinProvider, decodeDarwinInspection } from "./darwin.ts";
import { darwinTables, mountReadOnly, type Table } from "./mounts.ts";
import { noopStallWitness, platformSeams } from "./platform.ts";

void test("Darwin inspection preserves aggregate denials and distinguishes activity from uncertainty", () => {
  const frame = Buffer.alloc(100);
  const reply = () => decodeDarwinInspection(frame.toString("hex"));
  for (const [index, value] of [1, 2, 3, 4, 5, 0, 7, 6, 8].entries())
    frame.writeUInt32LE(value, index * 4);
  assert.deepEqual(reply(), {
    table: "0".repeat(64),
    anchors: "0".repeat(64),
    visibility: "same-uid-visible",
    mount: "sample",
    processStatus: "excluded-paths",
    sameUid: 3,
    otherUid: 4,
    deniedIdentity: 5,
    exited: 0,
    deniedPath: 7,
    cwd: 6,
    vnode: 8,
  });
  frame.writeUInt32LE(1, 4);
  assert.equal(reply(), undefined);
  frame.writeUInt32LE(0, 24);
  assert.equal(reply()?.processStatus, "sample");
  frame.writeUInt32LE(3, 4);
  frame.writeUInt32LE(2, 0);
  assert.equal(reply()?.processStatus, "active");
  assert.equal(reply()?.mount, "changed");
  frame.writeUInt32LE(7, 4);
  assert.equal(reply(), undefined);
  assert.equal(decodeDarwinInspection(frame.toString("hex") + "00"), undefined);
  assert.equal(decodeDarwinInspection("0".repeat(71)), undefined);
  assert.equal(decodeDarwinInspection("x".repeat(72)), undefined);
  assert.equal(platformSeams("darwin").inspectDarwin, undefined);
  assert.equal(platformSeams("linux").inspectDarwin, undefined);
});

void test("Darwin seal compares both directory identities and the whole APFS table", () => {
  const provider = createDarwinProvider({ witness: noopStallWitness, monotonic: () => 0 });
  const paths = { target: "/topic", admin: "/repo/.git/worktrees/topic" };
  const snapshot = (table: string, anchors: string): Table => {
    const result: Table = [];
    darwinTables.set(result, { ...paths, table, anchors });
    return result;
  };
  const before = snapshot("a", "b");
  assert.equal(mountReadOnly(before, paths.target), false);
  assert.equal(mountReadOnly(before, "/unrelated"), true);
  assert.equal(provider.diffDetailed(before, snapshot("a", "b"), paths).status, "unchanged");
  for (const after of [snapshot("c", "b"), snapshot("a", "d"), []]) {
    assert.equal(provider.diffDetailed(before, after, paths).status, "mount-changed");
  }
  assert.equal(
    provider.diffDetailed(before, before, { ...paths, admin: "/other" }).status,
    "mount-changed",
  );
  assert.equal(
    provider.diffDetailed(before, snapshot("a", ""), paths, "post-git").status,
    "unchanged",
  );
  assert.equal(
    provider.diffDetailed(before, snapshot("other", ""), paths, "post-git").status,
    "mount-changed",
  );
});

void test("Darwin transport and Git share the remaining phase budget", () => {
  assert.equal(darwinBudget(4000, 1, 2000), 2000);
  assert.equal(darwinBudget(4000, 3998.2, 2000), 1);
  for (const now of [3999.9, 4000, 4010, NaN]) assert.equal(darwinBudget(4000, now, 2000), 0);
});

void test("Darwin never spawns after the commit deadline and passes only the remaining time", async () => {
  const timeouts: number[] = [];
  const launch = (timeout: number) => {
    timeouts.push(timeout);
    return Promise.resolve({
      ok: true,
      exitCode: 0,
      signal: null,
      timedOut: false,
      groupSurvived: false,
      stderrTail: "",
    });
  };
  assert.equal(await launchWithinDeadline(500, () => 500, launch), undefined);
  await launchWithinDeadline(500, () => 493.6, launch);
  assert.deepEqual(timeouts, [6]);
});
