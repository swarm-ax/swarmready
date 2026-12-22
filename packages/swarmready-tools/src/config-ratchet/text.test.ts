import assert from "node:assert/strict";
import { test } from "node:test";

import { hasUserinfo } from "../shared/evidence-set.ts";
import { sanitizeLegacyLine } from "../shared/output.ts";
import { errorLine, jsonLine, redactUrls } from "./text.ts";

void test("redacts every URL form that carries credentials", () => {
  for (const [text, expected] of [
    ["https://user:s3cret@host/x", "<redacted-url>"],
    ["https:/user:s3cret@host/x", "<redacted-url>"],
    ["https:///user:s3cret@host/x", "<redacted-url>"],
    ["https:\\\\user:s3cret@host/x", "<redacted-url>"],
    ["HTTPS://token@host/x", "<redacted-url>"],
    ["ssh://git:s3cret@host/x", "<redacted-url>"],
    ["a1b2c3:https:/user:s3cret@host/x next", "a1b2c3:<redacted-url> next"],
    ["--https://user:s3cret@host", "<redacted-url>"],
    ["my_x://user:s3cret@host", "my_<redacted-url>"],
    ["://user:s3cret@host", "<redacted-url>"],
    ["a://b://user:s3cret@host", "a://<redacted-url>"],
    ["https://user:s3\ncr\u0007et@host/x", "<redacted-url>"],
    ["http://a\\b:s3cret@host/x", "<redacted-url>"],
    ["https://user:pass@host/path", "<redacted-url>"],
    ["https://user:s3cret%20word@host/path", "<redacted-url>"],
    ["https://user:s3cret word@host/path", "<redacted-url>"],
    ["https://user:s3cret\n@host/path", "<redacted-url>"],
    ["https://user:s3cret\t@host/path", "<redacted-url>"],
    ["https://user:s3cret\u0007@host/path", "<redacted-url>"],
    ["https://user\n:pass@host/path", "<redacted-url>"],
    ["http:\t//user:pass@host/path", "<redacted-url>"],
    ["https://token@host then a@b", "<redacted-url> then a@b"],
    ["https://example.org and https://u:p@h/x", "https://example.org and <redacted-url>"],
  ] as const) {
    const redacted = redactUrls(text);
    assert.equal(redacted, expected);
    assert.equal(hasUserinfo(redacted), false);
  }
});

void test("keeps paths and URLs without credentials", () => {
  for (const text of [
    "packages/@scope/a:b.json",
    "main@{upstream}",
    "ssh://git@host/x",
    "https://host/@scope/pkg?user:x@y",
    "a:b@c",
    "C:\\work\\@scope\\x",
    "See https://example.org for @scope/pkg",
    "See https://example.org (owner @team)",
    "See https://example.org then contact user@host",
    "https://example.org/path @scope/pkg",
    "http://localhost:8080 for @scope/pkg",
    "http://[::1]:8080 for @scope/pkg",
  ])
    assert.equal(redactUrls(text), text);
});

void test("a JSON line stays equivalent, printable and unchanged by the line sanitizer", () => {
  const value = ["https://a.invalid", "b:c@d", "\u0007\u007f\u0085\u009b31m\u2028", '\\" @'];
  const line = jsonLine(JSON.stringify(value));
  assert.deepEqual(JSON.parse(line), value);
  assert.match(line, /^[^\p{Cc}\u2028\u2029]+$/u);
  assert.equal(sanitizeLegacyLine(line), line);
  assert.equal(jsonLine('x "https://a.invalid"'), 'x "https://a.invalid"');
});

void test("an error line collapses whitespace and shows other controls", () => {
  assert.equal(errorLine('a\n b\t"x\u001b[31m"\u2028c'), 'a b "x\\u001b[31m" c');
  assert.equal(errorLine('"https:/u:p@h/x" is missing'), '"<redacted-url>" is missing');
});

void test("redaction is linear in the input", () => {
  for (const unit of ["a", "a:", "a:/", "a://b", "@", "a:b@", '"', "\\"])
    assert.equal(typeof redactUrls(unit.repeat(100_000) + "@"), "string");
  for (const head of ["@ https://", "@ https://u:", "@ https://["])
    assert.equal(typeof redactUrls(head + "a ".repeat(32_000)), "string");
});
