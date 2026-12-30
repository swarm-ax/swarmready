import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkDesignCriteriaDoc } from "./design-criteria-doc.ts";

const begin = "<!-- BEGIN GENERATED: design-criteria -->";
const end = "<!-- END GENERATED: design-criteria -->";
const guide = await readFile(new URL("../docs/design-criteria.md", import.meta.url), "utf8");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "swarmready-criteria-doc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const docs = join(root, "docs");
  await mkdir(docs);
  return { root, docs, file: join(docs, "design-criteria.md") };
}

await test("malformed markers prevent regeneration and preserve the original bytes", async (t) => {
  const cases = [
    ["missing begin", guide.replace(begin, "")],
    ["missing end", guide.replace(end, "")],
    ["duplicate begin at EOF", guide + begin],
    ["duplicate end before begin", end + "\n" + guide],
    ["begin with trailing space", guide.replace(begin, begin + " ")],
    ["begin with trailing text", guide.replace(begin, begin + " extra")],
    ["inline begin", guide.replace(begin, "keep me " + begin)],
    ["inline end", guide.replace(end, "KEEP_ME " + end)],
    ["end with trailing text", guide.replace(end, end + " extra")],
    ["end without final newline", guide.trimEnd()],
  ] as const;
  const { root, file } = await fixture(t);
  for (const [name, contents] of cases) {
    await t.test(name, async () => {
      await writeFile(file, contents);
      assert.match((await checkDesignCriteriaDoc(root, true)).join("\n"), /exactly one pair/u);
      assert.equal(await readFile(file, "utf8"), contents);
    });
  }
});

await test("regeneration replaces a stale block atomically and preserves its surrounding bytes and mode", async (t) => {
  const { root, docs, file } = await fixture(t);
  const generatedOnly = guide.slice(guide.indexOf(begin));
  const fresh = generatedOnly + "Texto después del bloque.\n";
  const stale = fresh.replace(begin + "\n", begin + "\nChanged content.\n");
  await writeFile(file, stale);
  await chmod(file, 0o640);
  const { ino, mode } = await stat(file);

  assert.match((await checkDesignCriteriaDoc(root)).join("\n"), /generated criteria are stale/u);
  assert.equal(await readFile(file, "utf8"), stale);
  assert.deepEqual(await checkDesignCriteriaDoc(root, true), []);
  assert.equal(await readFile(file, "utf8"), fresh);
  const replaced = await stat(file);
  assert.notEqual(replaced.ino, ino);
  assert.equal(replaced.mode, mode);
  assert.deepEqual(await readdir(docs), ["design-criteria.md"]);
  assert.deepEqual(await checkDesignCriteriaDoc(root), []);
  assert.deepEqual(await checkDesignCriteriaDoc(root, true), []);
  assert.equal((await stat(file)).ino, replaced.ino);
});
