import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { nativeEntries, scriptcProblems } from "./check-native.ts";
import { checkMapIteration, mapLoops } from "./native/map-iteration.ts";

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "check-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, content: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

void test("entries come from compiled bins, exports and native probes", (t) => {
  const dir = temporary(t);
  write(
    join(dir, "package.json"),
    JSON.stringify({
      bin: { tool: "./dist/cli.js", "tool-a": "dist/aliases/a.js" },
      exports: {
        "./package.json": "./package.json",
        "./lib": { types: "./dist/lib/index.d.ts", default: "./dist/lib/index.js" },
        "./sub": "./dist/sub.mjs",
        "./legacy": "./lib/legacy.js",
        "./gone": "./dist/gone.js",
      },
    }),
  );
  for (const name of [
    "native-probe.ts",
    "native-lib-probe.ts",
    "native-smoke.ts",
    "src/cli.ts",
    "src/aliases/a.ts",
    "src/lib/index.ts",
    "src/sub.mts",
  ])
    write(join(dir, name), "");
  assert.deepEqual(nativeEntries(dir), {
    entries: [
      "native-lib-probe.ts",
      "native-probe.ts",
      "src/aliases/a.ts",
      "src/cli.ts",
      "src/lib/index.ts",
      "src/sub.mts",
    ],
    problems: [
      "package.json target ./lib/legacy.js has no source mapping. Point it at dist/<path>.js.",
      "package.json target ./dist/gone.js needs src/gone.ts. Add it or fix the target.",
    ],
  });
});

void test("a scriptc helper without the execute bit fails with the rebuild command", (t) => {
  const dir = temporary(t);
  const scriptc = join(dir, "node_modules", "scriptc");
  write(join(dir, "package.json"), "{}");
  write(join(scriptc, "package.json"), JSON.stringify({ name: "scriptc", version: "0.0.0" }));
  assert.deepEqual(scriptcProblems(dir).problems, [
    "scriptc is not installed. Run pnpm rebuild scriptc",
  ]);
  write(join(scriptc, "bin", "scriptc.exe"), "", 0o755);
  write(
    join(scriptc, "bin", "scriptc.exe.json"),
    JSON.stringify({ ts7: "../tsc", llvm_package: "../llvm" }),
  );
  write(join(scriptc, "tsc"), "");
  for (const tool of ["scriptc-llvm-codegen", "scriptc-comptime"])
    write(join(scriptc, "llvm", "bin", tool), "", 0o755);
  assert.deepEqual(scriptcProblems(dir).problems, [
    join(scriptc, "tsc") + " is not executable. Run pnpm rebuild scriptc",
  ]);
  chmodSync(join(scriptc, "tsc"), 0o755);
  assert.deepEqual(scriptcProblems(dir), {
    compiler: join(scriptc, "bin", "scriptc.exe"),
    problems: [],
  });
});

void test("scriptc#5798 flags direct Map entries but permits copies and single iterators", async (t) => {
  const dir = temporary(t);
  const { compiler } = scriptcProblems(import.meta.dirname);
  write(
    join(dir, "total.ts"),
    `export function total(factor: number): number {
  let sum = 0;
  for (const label of ["a", "b"]) {
    const m = new Map<string, number>([[label, 1.29]]);
    for (const [, w] of m) sum += w / factor;
    for (const pair of m) { const [, w] = pair; sum += w / factor; }
    for (const [, w] of m.entries()) sum += w / factor;
    for (const w of m.values()) sum += w / factor;
    for (const k of m.keys()) sum += (m.get(k) ?? 0) / factor;
    m.forEach(w => { sum += w / factor; });
    for (const [, w] of Array.from(m)) sum += w / factor;
    for (const [, w] of [...m]) sum += w / factor;
    for (const [, w] of Object.entries({ a: 1.29 })) sum += w / factor;
    for (const w of new Set([1.29])) sum += w / factor;
  }
  return sum;
}`,
  );
  write(join(dir, "main.ts"), 'import { total } from "./total.ts"; console.log(total(2));');
  const problems = await checkMapIteration(compiler, dir, "main.ts", ["--node-islands", "off"]);
  assert.deepEqual(
    problems.map((line) => line.split(": ").at(0)),
    ["total.ts:5:5", "total.ts:6:5", "total.ts:7:5"],
  );
  for (const line of problems) assert.match(line, /scriptc#5798.*Array\.from\(map\)/u);
});

void test("IR requires intact locations and distinguishes user methods from helpers", () => {
  const loc = { file: "loop.ts", start: 10, end: 80 };
  const key = { kind: "mapIntrinsic", method: "iterKey", loc };
  const value = { ...key, method: "iterValue" };
  const fn = { name: "%map.entries.abcdef123456", body: [value, key] };
  function ir(body: unknown[], irVersion = 17) {
    return JSON.stringify({ irVersion, functions: [{ ...fn, body }] });
  }
  assert.deepEqual(mapLoops(ir([value, key, key])), [loc]);
  for (const change of [{ file: "other.ts" }, { start: 11 }, { end: 81 }])
    assert.deepEqual(mapLoops(ir([key, { ...value, loc: { ...loc, ...change } }])), []);
  assert.throws(() => mapLoops(ir([{ ...value, loc: undefined }])), /location/u);
  assert.throws(() => mapLoops(ir([], 18)), /version/u);
  assert.throws(() => mapLoops('{"irVersion":17,"functions":[]}'), /functions/u);
  assert.throws(() => mapLoops('{"irVersion":17,"functions":[{}]}'), /body/u);
});
