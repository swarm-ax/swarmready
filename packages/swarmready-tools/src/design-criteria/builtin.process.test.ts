import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

void test("invalid built-in modules leave the previous generated index intact", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "swarmready-design-criteria-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "src/design-criteria");
  const builtin = join(dir, "builtin");
  await Promise.all([
    cp(new URL("../../registry.ts", import.meta.url), join(root, "registry.ts")),
    cp(new URL("../shared/", import.meta.url), join(root, "src/shared"), { recursive: true }),
    mkdir(builtin, { recursive: true }),
    mkdir(join(root, "src/tools"), { recursive: true }),
    mkdir(join(root, "src/worktree/gates"), { recursive: true }),
    writeFile(join(root, "package.json"), '{"type":"module"}'),
  ]);
  const generate = () =>
    spawnSync(process.execPath, [join(root, "registry.ts")], { encoding: "utf8" });
  const index = join(dir, "builtin.generated.ts");
  await writeFile(
    join(builtin, "01-entry.ts"),
    'export const criterion = { id: "entry", order: 1 };',
  );
  const initial = generate();
  assert.equal(initial.status, 0, initial.stderr);
  const previous = await readFile(index, "utf8");

  for (const [file, definition, diagnostic] of [
    ["02-Wrong.ts", '{ id: "wrong", order: 2 }', /Rename 02-Wrong\.ts/u],
    ["02-other.ts", '{ id: "other", order: 3 }', /order to position 2/u],
    ["02-entry.ts", '{ id: "entry", order: 2 }', /unique ID/u],
    ["02-undefined.ts", "{ order: 2 }", /unique ID/u],
  ] as const) {
    const path = join(builtin, file);
    await writeFile(path, "export const criterion = " + definition + ";");
    const result = generate();
    assert.equal(result.status, 1, file);
    assert.match(result.stderr, diagnostic, file);
    assert.equal(await readFile(index, "utf8"), previous, file);
    await rm(path);
  }
});
