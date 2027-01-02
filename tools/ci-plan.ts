import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { basename, dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

import { gitFiles, runCommand } from "./git.ts";
import { buildModuleGraph, modulePath, type ModuleGraph } from "./module-graph.ts";
import {
  listTestFiles,
  readTestWeights,
  shardLoads,
  testOrSmokeSource,
  type TestWeights,
} from "./test-shards.ts";

export type TestPlan = {
  mode: "full" | "affected" | "docs-only";
  files: string[];
};

const shared =
  /(?:^(?:\.github|rules|templates)\/|(?:^|\/)(?:package\.json|pnpm-[^/]+\.yaml|[jt]sconfig[^/]*\.json|\.nvmrc|\.npmrc|\.[^/]+rc(?:\.json)?|[^/]+\.config\.[^/]+)$|(?:^|\/)(?:fixtures?|__fixtures__|test)\/|(?:^|\/)[^/]*fixture[^/]*\.(?:[m]?[jt]s|json|md)$)/u;
const sharedTools =
  /^(?:tools\/(?:test-isolation|test-runner|test-shards|ci-plan|module-graph|validation-key|test-weights)\.[^.]+|packages\/swarmready-tools\/registry\.ts|\.gitignore)$/u;
const docsPath = /^(?:docs\/.*\.(?:md|svg|png|jpg|webp)|changes\/.*\.md|(?:[^/]+\/)*[^/]+\.md)$/u;
const docsTest = /(?:\/docs(?:\/|-)|\/release-fragments[.-]|^tools\/check\.process\.test\.ts$)/u;

// These existing loaders have bounded inputs. An edit invalidates the audit and
// selects the full suite; the graph still records their known input edges.
export const boundedAuditPins: ReadonlyMap<string, string> = new Map([
  // The registry validates the built-ins it discovers under its local input directory.
  [
    "packages/swarmready-tools/registry.ts",
    "56621500b39ac94758a2e16c744231eb5dc4a4ee98338c33e30297251d27a86b",
  ],
  // The native check, schema and YAML loaders resolve pinned external packages.
  [
    "packages/swarmready-tools/check-native.ts",
    "42afb56426dc1aa9fc9018ba66bdfb6c966c5c054a88d45352014cf01e0db8f8",
  ],
  [
    "tools/lint-checks/docs-links.ts",
    "85e2cf07798d1c4fa00bae4da71c9eed7867e517e95c696487b61511bea62926",
  ],
  ["tools/release-inputs.ts", "a8c22df39a058ac36244136af1f7d575f5f82a2abf378106621211d14270f5f6"],
  ["tools/schema/oxlint.ts", "8f6d9308dec3c14d1e50f5e276f18071db7a04ccba6d5bb0e1cdbc289dd16732"],
  // The lock adapter loads a runtime builtin.
  [
    "packages/swarmready-tools/src/shared/lock.ts",
    "e59b2460c5636026f466cd66f1e26d61c4de7fbe536a5ce3a5e362ee87df91e0",
  ],
  // The plugin and its validation test enumerate the rule directory.
  [
    "packages/swarmready/src/index.ts",
    "fd446caf277375b6004fb738846737c44ff7db7b63378876dddea5f29fd3b670",
  ],
  [
    "packages/swarmready/src/index.test.ts",
    "3a35785b03eb5723e1af57fc863c6338cb3d633d8ada9ee6476858fba4acf5d4",
  ],
  // The harnesses inject stub builtins or reload the explicit git-program path.
  [
    "packages/swarmready-tools/src/worktree/identity-batch.process.test.ts",
    "1aeea6e74260cc2a82be40ab3c2d2de5a3bb0073bcf0d797f107cf8ecb13ebfb",
  ],
  [
    "packages/swarmready-tools/src/worktree/publication.process.test.ts",
    "7826197c9e337d696d63d1a090d87d48db1697a41b70f4934442a79bff725292",
  ],
  [
    "tools/worktree-program.test.ts",
    "209183113fcfdc574e066093e6081bf118797699ce3abb381b547909931f2e31",
  ],
  // Computed paths address test fixtures, explicitly modeled workspace builds,
  // shared preloads, or inputs in the research target checkout.
  [
    "packages/swarmready-tools/src/worktree/retire.process.test.ts",
    "e84804d7d85ad860a7856ea8e61d2a5d7521bd9b84ec57c3c4577af8d182a6c8",
  ],
  [
    "packages/swarmready/src/test/rule-harness.ts",
    "2371334a8a028238bafd59a81e74f0d48b8c63e3772d06e23c2c215820bedae7",
  ],
  [
    "tools/lint-checks/tests/line-headroom-counting.process.test.ts",
    "562669e2a248f07f441431b9b9ad4d235574c5fad32ed0f39787eefad490c1b8",
  ],
  [
    "tools/pack.process.test.ts",
    "28c1e64207c084d286d749bba0a02137d122578edf140a61ea78faf3ea446df5",
  ],
  [
    "tools/research/inventory-source.ts",
    "cdd97a2ae6d449cb203d0c8fc08b881525df05a75a634de45c920aa3eed45b36",
  ],
  [
    "tools/research/rule-timing-build.ts",
    "112605c5ac25c5846cb6668b92441cea2cdecdce8d2214a8c14fec5c196a4863",
  ],
  [
    "tools/research/rule-timing.process.test.ts",
    "cf354650345e112cb083c429e9fa9a071f21634192962659ecea8cec2f50e973",
  ],
]);

export function checkAuditDrift(root: string): string[] {
  const errors: string[] = [];
  for (const [file, expected] of boundedAuditPins) {
    const pathname = join(root, file);
    const diagnostic = `${file}:1: swarmready-check(audit-drift):`;
    if (lstatSync(pathname, { throwIfNoEntry: false })?.isFile() !== true) {
      errors.push(
        `${diagnostic} restore the audited file or update its path in tools/ci-plan.ts after re-auditing its inputs.`,
      );
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(pathname)).digest("hex");
    if (actual !== expected)
      errors.push(
        `${diagnostic} review the file's inputs and refresh its tools/ci-plan.ts pin to ${actual}.`,
      );
  }
  return errors;
}

const toolsPackage = "packages/swarmready-tools";
const lintPackage = "packages/swarmready";
const workspaceSource = /^(?:tools|packages)\//u;

export function selectTests(
  changed: readonly string[],
  known: ReadonlySet<string>,
  tests: readonly string[],
  graph: ModuleGraph,
  weights: TestWeights,
): TestPlan {
  const full: TestPlan = { mode: "full", files: [...tests].sort() };
  if (changed.length === 0 || graph.unbounded) return full;
  if (
    changed.some(
      (file) =>
        !known.has(file) || shared.test(file) || sharedTools.test(file) || graph.opaque.has(file),
    )
  )
    return full;
  const docsOnly = changed.every((file) => docsPath.test(file));
  if (
    changed.some(
      (file) => !docsPath.test(file) && (!workspaceSource.test(file) || !modulePath.test(file)),
    )
  )
    return full;

  const affected = new Set(changed);
  if (!docsOnly) for (const file of graph.opaqueProcessTests) affected.add(file);
  if (changed.some((file) => testOrSmokeSource.test(file)))
    affected.add("tools/test-evidence-boundary.test.ts");
  for (const file of affected)
    for (const importer of graph.importers.get(file) ?? []) affected.add(importer);

  const docsChanged = changed.some((file) => docsPath.test(file));
  const files = tests
    .filter((file) => affected.has(file) || (docsChanged && docsTest.test(file)))
    .sort();
  const [selected = 0, total = 0] = shardLoads([files, tests], weights);
  if (files.length === 0 || selected > total * 0.75) return full;
  return { mode: docsOnly ? "docs-only" : "affected", files };
}

function implicitInputs(file: string, files: readonly string[]): string[] {
  const under = (dir: string) =>
    files.filter((path) => path.startsWith(dir + "/") && !path.endsWith(".test.ts"));
  // Package and smoke tests invoke the published programs after running the build.
  if (file === "tools/pack.process.test.ts" || file === "tools/research/rule-timing-build.ts")
    return [...under(lintPackage), "tools/package-assets.ts"];
  if (
    file === "tools/tools-pack.process.test.ts" ||
    file === toolsPackage + "/npm/smoke.process.test.ts"
  )
    return under(toolsPackage);
  // These entry points enumerate their modules or validate repository-wide source policy.
  if (file === "tools/lint.ts")
    return [...under("tools/lint-checks"), lintPackage + "/src/index.ts"];
  if (file === toolsPackage + "/registry.ts")
    return under(toolsPackage + "/src/design-criteria/builtin");
  if (file === lintPackage + "/src/index.ts" || file === lintPackage + "/src/index.test.ts")
    return under(lintPackage + "/src/rules");
  if (file === toolsPackage + "/src/worktree/retire.process.test.ts")
    return under(toolsPackage + "/src/test");
  if (file === toolsPackage + "/src/shared/runtime.test.ts")
    return under(toolsPackage + "/src/shared");
  return [];
}

type Manifest = {
  name?: string;
  exports?: unknown;
  imports?: Record<string, unknown>;
};

function readJson<T>(root: string, file: string): T {
  return JSON.parse(readFileSync(join(root, file), "utf8")) as T;
}

function exportPaths(value: unknown): string[] {
  if (typeof value === "string") return value.startsWith("./") ? [value] : [];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(exportPaths);
}

function packageAliases(manifests: ReadonlyMap<string, Manifest>, importer: string) {
  const aliases = new Map<string, string[]>();
  for (const [folder, manifest] of manifests) {
    const exports = manifest.exports;
    if (manifest.name !== undefined && exports !== undefined) {
      const entries =
        typeof exports === "object" &&
        exports !== null &&
        Object.keys(exports).some((key) => key.startsWith("."))
          ? Object.entries(exports)
          : ([[".", exports]] as const);
      for (const [key, value] of entries) {
        aliases.set(
          manifest.name + key.slice(1),
          exportPaths(value).flatMap((path) => [
            posix.join(folder, path),
            posix.join(folder, path.replace(/^\.\/dist\//u, "./src/")),
          ]),
        );
      }
    }
    if (folder === "." || importer.startsWith(folder + "/"))
      for (const [key, value] of Object.entries(manifest.imports ?? {}))
        aliases.set(
          key,
          exportPaths(value).map((path) => posix.join(folder, path)),
        );
  }
  return aliases;
}

function externalModule(root: string, specifier: string, importer: string): boolean {
  if (!/^(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*$/u.test(specifier)) return false;
  try {
    const manifest = findPackageJSON(specifier, pathToFileURL(join(root, importer)));
    if (manifest === undefined) return false;
    const parts = specifier.split("/");
    const subpath = parts.slice(specifier.startsWith("@") ? 2 : 1).join("/");
    if (subpath === "") return true;
    const { exports } = readJson<Manifest>(dirname(manifest), basename(manifest));
    if (exports === undefined) return lstatSync(join(dirname(manifest), subpath)).isFile();
    if (typeof exports !== "object" || exports === null) return false;
    return Object.entries(exports).some(([key, value]) => {
      const [prefix = "", suffix = ""] = key.split("*");
      const path = "./" + subpath;
      if (key.includes("*") && path.startsWith(prefix) && path.endsWith(suffix)) {
        const capture = path.slice(prefix.length, path.length - suffix.length);
        return exportPaths(value).some((target) =>
          lstatSync(
            join(
              dirname(manifest),
              target.replace("*", () => capture),
            ),
          ).isFile(),
        );
      }
      return (
        key === path &&
        exportPaths(value).some((target) => lstatSync(join(dirname(manifest), target)).isFile())
      );
    });
  } catch {
    return false;
  }
}

function repoGraph(root: string, known: ReadonlySet<string>): ModuleGraph {
  const sources = new Map<string, string>();
  const manifests = new Map<string, Manifest>();
  for (const file of known) {
    if (modulePath.test(file)) sources.set(file, readFileSync(join(root, file), "utf8"));
    else if (docsPath.test(file)) sources.set(file, "");
    if (basename(file) === "package.json")
      manifests.set(posix.dirname(file), readJson<Manifest>(root, file));
  }
  // Model the registry generator from its directory inputs, even before a local build.
  for (const [directory, filename, pattern] of [
    [
      toolsPackage + "/src/tools/",
      toolsPackage + "/src/registry.generated.ts",
      /^[a-z][a-z0-9-]*\.ts$/u,
    ],
    [
      toolsPackage + "/src/worktree/gates/",
      toolsPackage + "/src/worktree/gates.generated.ts",
      /^[a-z][a-z0-9-]*\.ts$/u,
    ],
    [
      toolsPackage + "/src/design-criteria/builtin/",
      toolsPackage + "/src/design-criteria/builtin.generated.ts",
      /^[0-9]{2}-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.ts$/u,
    ],
  ] as const) {
    const imports = [...sources.keys()]
      .filter((file) => file.startsWith(directory) && pattern.test(file.slice(directory.length)))
      .map(
        (file) => "import " + JSON.stringify("./" + posix.relative(posix.dirname(filename), file)),
      );
    if (imports.length > 0) sources.set(filename, imports.sort().join("\n"));
  }
  const config = known.has("tsconfig.json")
    ? readJson<{
        extends?: unknown;
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      }>(root, "tsconfig.json")
    : {};
  if (config.extends !== undefined)
    throw new Error("The affected planner requires explicit root TypeScript paths.");
  const aliases = new Map(
    Object.entries(config.compilerOptions?.paths ?? {}).map(([key, paths]) => [
      key,
      paths.map((path) => posix.join(config.compilerOptions?.baseUrl ?? ".", path)),
    ]),
  );
  const files = [...sources.keys()];
  return buildModuleGraph(sources, {
    aliases: (file) => new Map([...aliases, ...packageAliases(manifests, file)]),
    external: (specifier, file) => externalModule(root, specifier, file),
    implicit: (file) => implicitInputs(file, files),
    scanReferences: (file) => file !== "tools/ci-plan.ts",
    bounded: boundedAuditPins,
  });
}

export function planTests(root: string, changed: readonly string[]): TestPlan {
  const tests = listTestFiles(root);
  const full: TestPlan = { mode: "full", files: tests };
  try {
    const known = new Set(
      gitFiles(root, ["--cached", "--others", "--exclude-standard"]).filter((file) => {
        if (!modulePath.test(file) && !changed.includes(file) && basename(file) !== "package.json")
          return true;
        return lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() === true;
      }),
    );
    if (tests.some((test) => !known.has(test))) return full;
    return selectTests(changed, known, tests, repoGraph(root, known), readTestWeights());
  } catch {
    return full;
  }
}

export function planFromGit(root: string, baseRef: string, local = false): TestPlan {
  const full: TestPlan = { mode: "full", files: listTestFiles(root) };
  try {
    const base = runCommand(
      "git",
      ["rev-parse", "--verify", "--end-of-options", baseRef + "^{commit}"],
      root,
    );
    if (base.status !== 0) return full;
    const diff = (...range: string[]) => {
      const result = runCommand(
        "git",
        ["diff", "--name-only", "-z", "--no-ext-diff", "--no-renames", ...range, "--"],
        root,
      );
      if (result.status !== 0) throw new Error("Cannot determine changed paths.");
      return result.stdout.split("\0").filter(Boolean);
    };
    const changed = diff(base.stdout.trim() + "...HEAD");
    if (local)
      changed.push(
        ...diff("--cached"),
        ...diff(),
        ...gitFiles(root, ["--others", "--exclude-standard"]),
      );
    return planTests(root, [...new Set(changed)]);
  } catch {
    return full;
  }
}

if (import.meta.main) {
  const [base, ...rest] = process.argv.slice(2);
  const output = process.env.GITHUB_OUTPUT;
  if (base === undefined || rest.length > 0)
    throw new Error("Run node tools/ci-plan.ts <baseRef>.");
  const plan = planFromGit(process.cwd(), base);
  if (output === undefined) process.stdout.write(JSON.stringify(plan) + "\n");
  else
    appendFileSync(
      output,
      "mode=" +
        plan.mode +
        "\nfiles=" +
        (plan.mode === "full" ? "" : JSON.stringify(plan.files)) +
        "\n",
    );
}
