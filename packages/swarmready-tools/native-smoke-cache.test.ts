import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { test } from "node:test";

import { nativeSmokeCacheRoot } from "./native-smoke-cache.ts";

void test("native smoke falls back to temporary caches for unset and blank roots", () => {
  for (const root of [undefined, "", " \t\n"]) {
    assert.equal(nativeSmokeCacheRoot(root), undefined);
  }
});

void test("native smoke resolves a trimmed cache root before launching compilers", () => {
  const relative = nativeSmokeCacheRoot(" \tcompiler cache\n");
  assert.equal(relative, resolve(process.cwd(), "compiler cache"));
  assert.ok(isAbsolute(relative));
  const absolute = resolve(tmpdir(), "compiler cache");
  assert.equal(nativeSmokeCacheRoot(absolute), absolute);
});
