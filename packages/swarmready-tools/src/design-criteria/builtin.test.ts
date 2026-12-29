import assert from "node:assert/strict";
import { test } from "node:test";

import { checkPrivacyFiles, termsFromEnvironment } from "../../../../tools/privacy.ts";
import { builtinCriteria } from "./builtin.generated.ts";

void test("built-in design criteria have unique IDs and contiguous order", () => {
  assert.equal(builtinCriteria.length, 17);
  assert.equal(new Set(builtinCriteria.map(({ id }) => id)).size, 17);
  assert.deepEqual(
    builtinCriteria.map(({ order }) => order),
    Array.from({ length: 17 }, (_, index) => index + 1),
  );
});

void test("built-in design criteria have valid categories, titles and standalone statements", () => {
  const categories = new Set(["agents", "architecture", "quality", "way-of-working"]);
  for (const criterion of builtinCriteria) {
    assert.ok(categories.has(criterion.category), "Invalid category at order " + criterion.order);
    assert.ok(criterion.title.trim(), "Empty title at order " + criterion.order);
    assert.match(
      criterion.statement,
      /^\p{Lu}.*\.$/u,
      "Incomplete statement at order " + criterion.order,
    );
  }
});

void test("built-in design criteria contain public-safe text", async () => {
  const { terms } = await termsFromEnvironment();
  const files = builtinCriteria.map(({ id, order, category, title, statement }) => ({
    pathname: "builtin criterion " + order,
    contents: Buffer.from([id, category, title, statement].join("\n")),
  }));
  assert.deepEqual(checkPrivacyFiles(files, terms), []);
});
