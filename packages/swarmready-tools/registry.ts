import { readdirSync } from "node:fs";

import type { BuiltinCriterion } from "./src/design-criteria/types.ts";
import { atomicWrite, readOptional, sweepTemporaries } from "./src/shared/files.ts";

const modules = readdirSync(new URL("./src/tools/", import.meta.url))
  .filter((name) => /^[a-z][a-z0-9-]*\.ts$/u.test(name))
  .sort();
const imports = modules.map(
  (file, index) => "import * as tool" + index + ' from "./tools/' + file + '";',
);
const content =
  imports.join("\n") +
  "\nexport const registry = [" +
  modules
    .map((_, index) => {
      const tool = "tool" + index;
      return "{schema:" + tool + ".schema,run:" + tool + ".run,codes:" + tool + ".codes}";
    })
    .join(", ") +
  "];\n";
const src = import.meta.dirname + "/src";
sweepTemporaries(src);
if (readOptional(src + "/registry.generated.ts") !== content)
  atomicWrite(src + "/registry.generated.ts", content);

const worktree = src + "/worktree";
const gates = readdirSync(worktree + "/gates")
  .filter((name) => name.endsWith(".ts"))
  .sort();
for (const file of gates)
  if (!/^[a-z][a-z0-9-]*\.ts$/u.test(file))
    throw new Error("Rename " + file + " to a lowercase gate module in src/worktree/gates.");
const index =
  gates
    .map((file, i) => "import { gate as gate" + i + ' } from "./gates/' + file + '";')
    .join("\n") +
  "\nexport const gateFiles = " +
  JSON.stringify(gates) +
  ";\nexport const gates = [" +
  gates.map((_, i) => "gate" + i).join(", ") +
  "].sort((a,b)=>a.order-b.order);\n";
sweepTemporaries(worktree);
if (readOptional(worktree + "/gates.generated.ts") !== index)
  atomicWrite(worktree + "/gates.generated.ts", index);

const designCriteria = src + "/design-criteria";
const builtins = readdirSync(designCriteria + "/builtin")
  .filter((name) => name.endsWith(".ts"))
  .sort();
const ids = new Set<string>();
const builtinImports: string[] = [];
for (const [index, file] of builtins.entries()) {
  if (!/^[0-9]{2}-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.ts$/u.test(file))
    throw new Error("Rename " + file + " to NN-kebab-case.ts in src/design-criteria/builtin.");
  const specifier = "./builtin/" + file;
  const { criterion } = (await import("./src/design-criteria/builtin/" + file)) as {
    criterion?: BuiltinCriterion;
  };
  const order = index + 1;
  if (
    typeof criterion?.id !== "string" ||
    criterion.order !== order ||
    file !== String(order).padStart(2, "0") + "-" + criterion.id + ".ts" ||
    ids.has(criterion.id)
  )
    throw new Error(
      "Give " + file + " a unique ID and match its filename and order to position " + order + ".",
    );
  ids.add(criterion.id);
  builtinImports.push(
    "import { criterion as criterion" + index + " } from " + JSON.stringify(specifier) + ";",
  );
}
const builtinIndex =
  builtinImports.join("\n") +
  "\nexport const builtinCriteria = [" +
  builtins.map((_, index) => "criterion" + index).join(", ") +
  "] as const;\n";
sweepTemporaries(designCriteria);
if (readOptional(designCriteria + "/builtin.generated.ts") !== builtinIndex)
  atomicWrite(designCriteria + "/builtin.generated.ts", builtinIndex);
