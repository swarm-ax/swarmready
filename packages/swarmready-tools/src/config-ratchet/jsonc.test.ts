import assert from "node:assert/strict";
import { test } from "node:test";

import { parseObject } from "./config.ts";
import { parseJsonc, stripJsonc } from "./jsonc.ts";

void test("accepts comments and trailing commas wherever JSONC allows them", () => {
  for (const [source, expected] of [
    ['{"a":1}', { a: 1 }],
    ['\uFEFF// lead\n{"a":1}// end', { a: 1 }],
    ['{"a":/* x */1/**/,/* } */}', { a: 1 }],
    ["{/***/}", {}],
    ['{"a":1 // cr\r,"b":2 // crlf\r\n}', { a: 1, b: 2 }],
    ['{"a":[1,{"b":[2,],},],}', { a: [1, { b: [2] }] }],
    ['{"a":[[],[],] , // tail ]\n /* } */ }', { a: [[], []] }],
    ['{"a":[true,null,"x",]}', { a: [true, null, "x"] }],
    ["[1, 2, ]", [1, 2]],
    [' "text" ', "text"],
  ] as const)
    assert.deepEqual(parseJsonc(source), expected, source);
});

void test("leaves string contents alone", () => {
  for (const value of [
    "// not a comment",
    "/* not a comment */",
    "https://host.invalid/a//b",
    "/*",
    ",]",
    ",}",
    'quote " // x',
    "backslash \\",
    'both \\" ,]',
    "\u2028\u2029\u0085é😀\ud800",
    "\u0000\u001f\n\t",
  ]) {
    const source = JSON.stringify({ [value]: [value, value] });
    assert.equal(stripJsonc(source), source);
    assert.deepEqual(parseJsonc(source.replace("]}", ", /* , */ ], }")), {
      [value]: [value, value],
    });
  }
});

void test("rejects everything else", () => {
  for (const source of [
    "",
    "// only a comment",
    '{"a":1} /*',
    '{"a":1 /*/}',
    '{"a":1} /',
    '{"a":1 / 2}',
    "[1,,2]",
    "[1,,]",
    "[1,/**/,]",
    "[,]",
    "[,1]",
    "{,}",
    '{"a":,}',
    '{"a",}',
    '{"a":1},',
    ",",
    "[1/**/2]",
    "[tr/**/ue]",
    "[1 2]",
    "{'a':1}",
    "{a:1}",
    '{"a":1}}',
    '{"a":"open',
    '{"a":"open\\',
    '{"a":"raw\nnewline"}',
    '{"a":"raw\u0001control"}',
    '{"a":\u00a01}',
    "[01]",
    "[NaN]",
    "# x\n{}",
  ])
    assert.throws(() => parseJsonc(source), SyntaxError, JSON.stringify(source));
});

void test("an unsafe key stays an own property", () => {
  const value = parseObject('{"__proto__":{"rules":{}},}', "x.json");
  assert.deepEqual(Object.keys(value), ["__proto__"]);
  assert.equal(value["rules"], undefined);
});

void test("config files must hold one JSON object", () => {
  assert.deepEqual(parseObject('{"a":1,}', "x.json"), { a: 1 });
  for (const source of ["[]", "[{},]", "null", '"x"', "1", "true", "{", '{"a":"s3cret'])
    assert.throws(
      () => parseObject(source, "a b.json"),
      {
        message:
          '"a b.json": invalid JSON object. Fix the JSON or restore a valid config before retrying.',
      },
      source,
    );
});

void test("scans each character a bounded number of times", () => {
  const count = 200_000;
  const source = `{"a":[${"1, /* , */ // ]\n".repeat(count)}],}`;
  assert.equal((parseJsonc(source) as { a: number[] }).a.length, count);
  // Unterminated openers fail on the first one instead of rescanning the tail for each.
  assert.throws(() => parseJsonc("/* ".repeat(count)), SyntaxError);
  assert.throws(() => parseJsonc('"\\"'.repeat(count)), SyntaxError);
  assert.throws(() => parseJsonc(`[${",".repeat(count)}]`), SyntaxError);
});
