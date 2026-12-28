import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeDarwinInspection } from "./darwin.ts";
import { platformSeams } from "./platform.ts";

void test("Darwin inspection preserves aggregate denials and distinguishes activity from uncertainty", () => {
  const frame = Buffer.alloc(36);
  const reply = () => decodeDarwinInspection(frame.toString("hex"));
  for (const [index, value] of [1, 2, 3, 4, 5, 0, 7, 6, 8].entries())
    frame.writeUInt32LE(value, index * 4);
  assert.deepEqual(reply(), {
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
