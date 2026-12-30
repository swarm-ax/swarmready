import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parseOptions, reportCliError } from "./diagnostic.ts";
import { repositoryRoot } from "./git.ts";

const guide = "docs/design-criteria.md";
const begin = "<!-- BEGIN GENERATED: design-criteria -->\n";
const end = "<!-- END GENERATED: design-criteria -->";
const command = "node tools/design-criteria-doc.ts";

export async function checkDesignCriteriaDoc(root: string, write = false): Promise<string[]> {
  const file = join(root, guide);
  const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return Buffer.alloc(0);
  });
  // Latin-1 preserves the surrounding bytes when replacing the generated block.
  const source = bytes.toString("latin1");
  const [before = "", block = "", ...extra] = source.split(begin);
  const [current = "", after = "", ...endExtra] = block.split(end);
  if (
    !before.endsWith("\n") ||
    !block.includes(end) ||
    !after.startsWith("\n") ||
    before.includes(end) ||
    extra.length > 0 ||
    endExtra.length > 0
  ) {
    return [
      `${guide}:1: swarmready-check(design-criteria-doc): Restore the guide and exactly one pair of generated marker lines, then run ${command} --write.`,
    ];
  }

  await import("../packages/swarmready-tools/registry.ts");
  const { renderCriteriaMarkdown } =
    await import("../packages/swarmready-tools/src/design-criteria/check.ts");
  const { builtinCriteria } =
    await import("../packages/swarmready-tools/src/design-criteria/builtin.generated.ts");
  const expected = Buffer.from("\n" + renderCriteriaMarkdown(builtinCriteria) + "\n").toString(
    "latin1",
  );
  if (current === expected) return [];
  if (!write) {
    return [
      `${guide}:1: swarmready-check(design-criteria-doc): generated criteria are stale. Run ${command} --write.`,
    ];
  }
  await writeFile(file, Buffer.from(before + begin + expected + end + after, "latin1"));
  return [];
}

if (import.meta.main) {
  try {
    const { values } = parseOptions(
      { options: { write: { type: "boolean" } } },
      `${command} [--write]`,
    );
    const errors = await checkDesignCriteriaDoc(repositoryRoot(), values.write);
    for (const error of errors) console.error(error);
    if (errors.length > 0) process.exitCode = 1;
  } catch (error) {
    reportCliError("design-criteria-doc", error);
  }
}
