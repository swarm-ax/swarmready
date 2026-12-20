import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { computeSetDigest, isSafeSetPath } from "./evidence-set.ts";

void test("set framing uses UTF-8 lengths and byte order, independent of input order", () => {
  const sha256 = "a".repeat(64);
  const a = { path: "\uE000", bytes: 12, sha256 },
    b = { path: "😀", bytes: 0, sha256 };
  const expected = createHash("sha256")
    .update("swarmready-evidence-set-v1\n" + sha256 + " 12 3:\uE000\n" + sha256 + " 0 4:😀\n")
    .digest("hex");
  assert.equal(computeSetDigest([b, a]), expected);
  assert.equal(computeSetDigest([a, b]), expected);
  assert.notEqual(computeSetDigest([a]), sha256);
  assert.notEqual(
    computeSetDigest([{ ...a, path: "1:a" }]),
    computeSetDigest([{ ...a, path: "a", bytes: 121 }]),
  );
  for (const input of [
    [],
    [a, a],
    [{ ...a, bytes: -1 }],
    [{ ...a, bytes: 1.5 }],
    [{ ...a, sha256: sha256.toUpperCase() }],
  ])
    assert.equal(computeSetDigest(input), undefined);
  for (const path of [
    "",
    "a//b",
    "a/../b",
    "/a",
    "a/.",
    "a/.git/b",
    "a\nb",
    "\0",
    "\u0080",
    "\uFFFD",
    "https://token@localhost",
    "é".repeat(2049),
  ])
    assert.equal(isSafeSetPath(path), false);
});
