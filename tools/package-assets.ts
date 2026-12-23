import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { singleLine } from "./diagnostic.ts";

const defaultPkg = new URL("../packages/swarmready/", import.meta.url);

export function stripPackageManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  const result = { ...manifest };
  delete result.scripts;
  delete result.devDependencies;
  delete result.publishConfig;
  return result;
}

function formatBuildError(error: string): string {
  const line = singleLine(error);
  return line.includes("pnpm check") ? line : `${line} Run pnpm check.`;
}

async function stagePackage(root: string): Promise<string[]> {
  const { renderCatalog } = await import("./catalog-index.ts");
  const { readCatalog } = await import("./schema.ts");
  const catalog = await readCatalog(root);
  if (catalog.errors.length > 0) return catalog.errors.map(formatBuildError);

  const rootUrl = pathToFileURL(`${root.replace(/\/+$/u, "")}/`);
  const pkg = new URL("packages/swarmready/", rootUrl);
  const dist = new URL("dist/", pkg);
  const staging = new URL(".pack/", pkg);

  const manifest = JSON.parse(await readFile(new URL("package.json", pkg), "utf8")) as Record<
    string,
    unknown
  >;
  const version = manifest.version;
  if (typeof version !== "string" || version.trim() === "") {
    return [
      formatBuildError(
        "packages/swarmready/package.json:1: swarmready-package: missing string version.",
      ),
    ];
  }

  await cp(new URL("src/policy/", pkg), new URL("policy/", dist), { recursive: true });
  await mkdir(new URL("presets/", staging), { recursive: true });

  const packedManifest = stripPackageManifest(manifest);
  await Promise.all([
    writeFile(
      new URL("catalog.md", staging),
      renderCatalog(catalog.entries, catalog.presets, version),
    ),
    writeFile(new URL("package.json", staging), JSON.stringify(packedManifest, null, 2) + "\n"),
    cp(dist, new URL("dist/", staging), { recursive: true }),
    cp(new URL("LICENSE", rootUrl), new URL("LICENSE", staging)),
    cp(new URL("README.md", pkg), new URL("README.md", staging)),
    cp(new URL("presets/strict.json", pkg), new URL("presets/strict.json", staging)),
    cp(new URL("presets/base.json", pkg), new URL("presets/base.json", staging)),
    cp(new URL("presets/node-cli.json", pkg), new URL("presets/node-cli.json", staging)),
  ]);
  return [];
}

if (import.meta.main && process.argv[2] === "--clean") {
  await Promise.all([
    rm(new URL("dist/", defaultPkg), { recursive: true, force: true }),
    rm(new URL(".pack/", defaultPkg), { recursive: true, force: true }),
  ]);
} else if (import.meta.main) {
  try {
    const rootIndex = process.argv.indexOf("--root");
    const rootArg = rootIndex === -1 ? undefined : process.argv[rootIndex + 1];
    const { repositoryRoot } = await import("./git.ts");
    const root = rootArg ?? repositoryRoot();
    const errors = await stagePackage(root);
    if (errors.length > 0) {
      for (const error of errors) console.error(error);
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(formatBuildError(`tools/package-assets.ts: ${message}`));
    process.exitCode = 1;
  }
}
