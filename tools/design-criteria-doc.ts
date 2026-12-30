import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { parseOptions, reportCliError } from "./diagnostic.ts";
import { repositoryRoot } from "./git.ts";

const guide = "docs/design-criteria.md";
const begin = "<!-- BEGIN GENERATED: design-criteria -->";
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
  const begins = source.split(begin);
  const [before = "", block = ""] = begins;
  const [current = "", after = "", ...endExtra] = block.split(end);
  if (
    begins.length !== 2 ||
    (before !== "" && !before.endsWith("\n")) ||
    before.includes(end) ||
    !block.startsWith("\n") ||
    !current.endsWith("\n") ||
    !after.startsWith("\n") ||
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
  const expected = Buffer.from("\n\n" + renderCriteriaMarkdown(builtinCriteria) + "\n").toString(
    "latin1",
  );
  if (current === expected) return [];
  if (!write) {
    return [
      `${guide}:1: swarmready-check(design-criteria-doc): generated criteria are stale. Run ${command} --write.`,
    ];
  }
  const mode = (await stat(file)).mode & 0o777;
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", mode);
  try {
    try {
      await handle.writeFile(Buffer.from(before + begin + expected + end + after, "latin1"));
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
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
