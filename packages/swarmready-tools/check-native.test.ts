import assert from "node:assert/strict";
import { readFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { irEntries, nativeEntries, scriptcProblems } from "./check-native.ts";
import { checkNativeIr, parseIr } from "./native/check-ir.ts";
import { mapLoops } from "./native/map-iteration.ts";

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
  const problems = await checkNativeIr(compiler, dir, "main.ts", ["--node-islands", "off"]);
  assert.deepEqual(
    problems.map((line) => line.split(": ").at(0)),
    ["total.ts:5:5", "total.ts:6:5", "total.ts:7:5"],
  );
  for (const line of problems) assert.match(line, /scriptc#5798.*Array\.from\(map\)/u);
});

void test("IR requires intact locations and distinguishes user methods from helpers", () => {
  const loops = (json: string) => mapLoops(parseIr(json).functions);
  const loc = { file: "loop.ts", start: 10, end: 80 };
  const key = { kind: "mapIntrinsic", method: "iterKey", loc };
  const value = { ...key, method: "iterValue" };
  const fn = { name: "%map.entries.abcdef123456", body: [value, key] };
  const coll = { ...fn, name: "%coll.iter.abcdef123456" };
  for (const [name, kind] of [
    ["this", "object"],
    ["other", "map"],
    ["coll", "map"],
  ]) {
    const helper = { ...coll, params: [{ name, type: { kind } }] };
    assert.deepEqual(
      loops(JSON.stringify({ irVersion: 17, functions: [helper] })),
      name === "coll" ? [] : [loc],
    );
  }
  function ir(body: unknown[], irVersion = 17) {
    return JSON.stringify({ irVersion, functions: [{ ...fn, body }] });
  }
  assert.deepEqual(loops(ir([value, key, key])), [loc]);
  for (const change of [{ file: "other.ts" }, { start: 11 }, { end: 81 }])
    assert.deepEqual(loops(ir([key, { ...value, loc: { ...loc, ...change } }])), []);
  assert.throws(() => loops(ir([{ ...value, loc: undefined }])), /location/u);
  assert.throws(() => loops(ir([], 18)), /version/u);
  assert.throws(() => loops('{"irVersion":17,"functions":[]}'), /functions/u);
  assert.throws(() => loops('{"irVersion":17,"functions":[{}]}'), /body/u);
});

void test("only unchanged aliases share the audited CLI's IR", (t) => {
  const dir = temporary(t);
  const cli = "src/cli.ts";
  const alias = "src/aliases/evidence.ts";
  const entries = [cli, alias];
  const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
  write(join(dir, cli), source(cli));
  write(join(dir, alias), source(alias));
  assert.deepEqual([...irEntries(dir, entries)], [cli]);
  assert.deepEqual([...irEntries(dir, [alias])], [alias]);
  write(join(dir, alias), source(alias) + "for (const pair of new Map()) console.log(pair);");
  assert.deepEqual([...irEntries(dir, entries)], entries);
  write(join(dir, alias), source(alias));
  write(join(dir, cli), "console.log(1);");
  assert.deepEqual([...irEntries(dir, entries)], entries);
});

void test("scriptc omits uncalled exports and generates safe Iterable copy helpers", async (t) => {
  const dir = temporary(t);
  const { compiler } = scriptcProblems(import.meta.dirname);
  const check = () => checkNativeIr(compiler, dir, "entry.ts", ["--node-islands", "off"]);
  const source = `export function total(m: Map<string, number>) {
    for (const [, w] of m) console.log(w / 2);
  }`;
  write(join(dir, "entry.ts"), source);
  assert.deepEqual(await check(), []);
  write(join(dir, "entry.ts"), source + '\ntotal(new Map<string, number>([["x", 1.29]]));');
  assert.match((await check()).join(""), /^entry.ts:2:5: .*scriptc#5798/u);
  write(
    join(dir, "entry.ts"),
    `function total(it: Iterable<[string, number]>, factor: number) {
    let a = 0, b = 0;
    for (const [, w] of Array.from(it)) a += w / factor;
    for (const [, w] of [...it]) b += w / factor;
    console.log(a, b);
  }
  total(new Map<string, number>([["a", 1.29], ["b", 1.29]]), 2);`,
  );
  assert.deepEqual(await check(), []);
});

void test("IR failures report stdout and a bounded compiler timeout", async (t) => {
  const dir = temporary(t);
  const compiler = join(dir, "compiler");
  write(compiler, "#!/bin/sh\necho SC1234\nexit 1\n", 0o755);
  const check = () => checkNativeIr(compiler, dir, "entry.ts", [], new Map(), 500);
  assert.match((await check()).join(""), /SC1234.*scriptc build entry.ts --emit ir/u);
  write(compiler, "#!/bin/sh\nsleep 20 & wait\n", 0o755);
  assert.match((await check()).join(""), /exceeded 500 ms.*retry pnpm check:native/u);
});

void test("IR locations resolve against the entry directory in source order", async (t) => {
  const dir = temporary(t);
  const compiler = join(dir, "compiler");
  const body = [4, 0].flatMap((start) =>
    ["iterValue", "iterKey"].map((method) => ({
      kind: "mapIntrinsic",
      method,
      loc: { file: "a b.ts", start, end: start + 1 },
    })),
  );
  const ir = JSON.stringify({ irVersion: 17, functions: [{ name: "total", body }] });
  write(
    compiler,
    `#!/bin/sh
for output do :; done
echo '${ir}' > "$output"
`,
    0o755,
  );
  write(join(dir, "a b.ts"), "a\n😀b");
  const sources = new Map<string, string>();
  const result = await checkNativeIr(compiler, dir, "entry.ts", [], sources);
  assert.deepEqual(
    result.map((line) => line.split(": ")[0]),
    ["a b.ts:1:1", "a b.ts:2:3"],
  );
  assert.equal(sources.size, 1);
  write(compiler, "#!/bin/sh\nexit 0\n", 0o755);
  assert.match(
    (await checkNativeIr(compiler, dir, "entry.ts", [])).join(""),
    /Verify the pinned compiler IR.*scriptc build entry.ts/u,
  );
});

void test("unionRetype rejects the pre-#859 publication return", async (t) => {
  const dir = temporary(t);
  const { compiler } = scriptcProblems(import.meta.dirname);
  write(
    join(dir, "entry.ts"),
    `type Result = { ok: true } | { ok: false; next?: string };
async function verifyOriginBranchReachable(cond: boolean, retry: string): Promise<Result> {
  return cond ? { ok: false, next: retry } : { ok: false };
}
console.log((await verifyOriginBranchReachable(process.argv.length > 2, "retry")).ok);`,
  );
  assert.deepEqual(await checkNativeIr(compiler, dir, "entry.ts", ["--node-islands", "off"]), [
    "entry.ts:3:10: scriptc unionRetype can select the wrong discriminated union arm. Collapse the result to a single record shape.",
  ]);
});

void test("unionRetype accepts disjoint record shapes", async (t) => {
  const dir = temporary(t);
  const { compiler } = scriptcProblems(import.meta.dirname);
  write(
    join(dir, "entry.ts"),
    `type Result = { ok: true; count: number } | { ok: false; reason: string; detail?: string };
async function check(cond: boolean, reason: string, detail: string | undefined): Promise<Result> {
  return cond ? { ok: false, reason, detail } : { ok: false, reason };
}
console.log((await check(process.argv.length > 2, "reason", undefined)).ok);`,
  );
  assert.deepEqual(await checkNativeIr(compiler, dir, "entry.ts", ["--node-islands", "off"]), []);
});

void test("unionRetype accepts a sibling that would drop a required field", async (t) => {
  const dir = temporary(t);
  const { compiler } = scriptcProblems(import.meta.dirname);
  write(
    join(dir, "entry.ts"),
    `type Result = { ok: true } | { ok: false; reason: string; detail?: string };
async function check(cond: boolean, reason: string, detail: string | undefined): Promise<Result> {
  return cond ? { ok: false, reason, detail } : { ok: false, reason };
}
console.log((await check(process.argv.length > 2, "reason", undefined)).ok);`,
  );
  assert.deepEqual(await checkNativeIr(compiler, dir, "entry.ts", ["--node-islands", "off"]), []);
});

for (const [name, result, expression] of [
  [
    "path",
    "{ ok: true } | { ok: false; path?: string }",
    "{ ok: false, path: retry } : { ok: false }",
  ],
  [
    "detail",
    "{ ok: true } | { ok: false; detail?: string }",
    "{ ok: false, detail: retry } : { ok: false }",
  ],
  [
    "three arms",
    '{ kind: "a" } | { kind: "b"; next?: string } | { kind: "c"; n?: string }',
    '{ kind: "b", next: retry } : { kind: "b" }',
  ],
  [
    "multi-literal",
    '{ k: "a" | "z" } | { k: "b"; next?: string }',
    '{ k: "b", next: retry } : { k: "b" }',
  ],
  [
    "nested records",
    "{ ok: true; d: { a: string } } | { ok: false; d: { a: string; b?: string } }",
    "{ ok: false, d: { a: retry, b: retry } } : { ok: false, d: { a: retry } }",
  ],
]) {
  void test("unionRetype rejects a collision with " + name, async (t) => {
    const dir = temporary(t);
    const { compiler } = scriptcProblems(import.meta.dirname);
    write(
      join(dir, "entry.ts"),
      `type Result = ${result};
async function check(cond: boolean, retry: string): Promise<Result> {
  return cond ? ${expression};
}
console.log(await check(process.argv.length > 2, "retry"));`,
    );
    const problems = await checkNativeIr(compiler, dir, "entry.ts", ["--node-islands", "off"]);
    assert.equal(problems.length, 1);
    assert.match(
      problems[0] ?? "",
      /^entry\.ts:3:10: .*Collapse the result to a single record shape\.$/u,
    );
  });
}
