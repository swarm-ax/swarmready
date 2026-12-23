import assert from "node:assert/strict";
import { copyFile, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { repositoryRoot, runCommand, type CommandResult } from "./git.ts";
import { reusePack } from "./pack-cache.ts";
import { readCatalog } from "./schema.ts";

const packageName = "@swarm-ax/swarmready";
const minimumNode = "22.17.0";
type Manager = "npm" | "pnpm";

function assertSuccess(result: CommandResult): void {
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

async function pack(cwd: string): Promise<string> {
  const packedTarball = process.env.SWARMREADY_PACK_TARBALL;
  if (packedTarball !== undefined && packedTarball !== "") {
    const archive = path.basename(packedTarball);
    await copyFile(packedTarball, path.join(cwd, archive));
    return archive;
  }
  const root = repositoryRoot();
  return reusePack(root, cwd, () => buildPack(root, cwd));
}

async function buildPack(root: string, cwd: string): Promise<string> {
  assertSuccess(
    runCommand("pnpm", ["--filter", packageName, "pack", "--pack-destination", cwd], root),
  );
  const archives = (await readdir(cwd)).filter((file) => file.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const [archive] = archives;
  assert.ok(archive !== undefined);
  return archive;
}

async function configure(
  cwd: string,
  preset: string,
  respectEslintDisableDirectives = false,
): Promise<void> {
  await writeFile(
    path.join(cwd, ".oxlintrc.json"),
    JSON.stringify({
      extends: [`./node_modules/${packageName}/presets/${preset}.json`],
      options: { respectEslintDisableDirectives },
    }),
  );
}

async function verifySuppressionGuards(cwd: string, t: TestContext): Promise<void> {
  for (const respectEslint of [false, true]) {
    await configure(cwd, "base", respectEslint);
    for (const prefix of ["eslint", "oxlint"]) {
      await t.test(
        `blocks ${prefix} guard suppression with respectEslintDisableDirectives=${respectEslint}`,
        async (mode) => {
          const guards = "swarmready/no-policy-suppression, swarmready/require-suppression-reason";
          const policy = `${guards}, max-params -- legacy`;
          const otherPrefix = prefix === "eslint" ? "oxlint" : "eslint";
          const fn =
            "export const sum = (a: number, b: number, c: number, d: number, e: number): number => a + b + c + d + e;";
          const pair = `/* ${prefix}-disable */ // ${prefix}-disable-line`;
          const fixtures = {
            named: `/* ${prefix}-disable ${policy} */\n${fn}`,
            inline: `${fn} // ${prefix}-disable-line ${policy}`,
            next: `// ${prefix}-disable-next-line ${policy}\n${fn}`,
            chain: `/* ${prefix}-disable unicorn/no-abusive-eslint-disable -- migration */\n/* ${prefix}-disable */\n${fn}`,
            bare: `/* ${prefix}-disable*/\r\nexport {};`,
            justified: `/* ${prefix}-disable -- x */\r\nexport {};`,
            line: `export {}; // ${prefix}-disable-line\r\n`,
            pair: ` ${pair}\n${fn}\n`,
            pairNamed: ` /* ${prefix}-disable ${policy} */ // ${prefix}-disable-line ${policy}\n${fn}`,
            pairNext: ` /* ${prefix}-disable-next-line ${policy} */ // ${prefix}-disable-line\n${fn}`,
            pairMixed: ` /* ${prefix}-disable */ // ${otherPrefix}-disable-line\n${fn}`,
            pairBom: `\uFEFF${pair}\n${fn}`,
            pairShebang: `#!/usr/bin/env node\n ${pair}\n${fn}`,
            pairCrlf: ` ${pair}\r\n${fn}\r\n`,
            pairNoTrailingNewline: ` ${pair}\n${fn}`,
            pairLastLine: `${fn}\n ${pair}`,
            triple: `/* ${prefix}-disable-line */ ${pair}\n${fn}`,
            lastNext: `/* ${prefix}-disable */\n${fn}\n// ${prefix}-disable-next-line`,
            lastNextNewline: `/* ${prefix}-disable */\n${fn}\n// ${prefix}-disable-next-line\n`,
            lastBlock: `/* ${prefix}-disable */`,
            singleNext: `// ${prefix}-disable-next-line`,
            singleNextBom: `\uFEFF// ${prefix}-disable-next-line`,
            singleBlockBom: `\uFEFF/* ${prefix}-disable */`,
          };
          const files = await Promise.all(
            Object.entries(fixtures).map(async ([name, fixture]) => {
              const file = `${name}.ts`;
              await writeFile(path.join(cwd, file), fixture);
              return file;
            }),
          );
          const diagnostics = lintFailures(cwd, "npm", files);
          for (const name of Object.keys(fixtures)) {
            await mode.test(name, () => {
              const file = `${name}.ts`;
              const policyCode = "swarmready(no-policy-suppression)";
              const reasonCode = "swarmready(require-suppression-reason)";
              assertDiagnostic(diagnostics, file, policyCode);
              assertDiagnostic(diagnostics, file, reasonCode);
              if (name.startsWith("pair") || name.startsWith("lastNext") || name === "triple") {
                const directives = name === "triple" ? 3 : 2;
                const found = diagnostics.filter(({ filename }) => filename === file);
                assert.equal(found.filter(({ code }) => code === policyCode).length, directives);
                assert.equal(found.filter(({ code }) => code === reasonCode).length, directives);
              }
            });
          }
        },
      );
    }
  }
}

async function verifyPackedContents(packageRoot: string): Promise<void> {
  const manifest = JSON.parse(
    await readFile(path.join(packageRoot, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  for (const field of ["bin", "dependencies", "optionalDependencies", "bundleDependencies"])
    assert.equal(manifest[field], undefined, `Remove ${field} from ${packageName}.`);
  assert.deepEqual(Object.keys(manifest["exports"] as Record<string, unknown>).toSorted(), [
    ".",
    "./package.json",
    "./presets/base.json",
    "./presets/node-cli.json",
    "./presets/strict.json",
  ]);
  const topLevel = await readdir(packageRoot);
  assert.deepEqual(topLevel.filter((entry) => entry !== "node_modules").toSorted(), [
    "LICENSE",
    "README.md",
    "catalog.md",
    "dist",
    "package.json",
    "presets",
  ]);
  const dist = await readdir(path.join(packageRoot, "dist"), { withFileTypes: true });
  assert.deepEqual(
    dist
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .toSorted(),
    ["policy", "rules"],
  );
}

async function installConsumer(cwd: string, archive: string, manager: Manager): Promise<void> {
  if (manager === "pnpm") {
    await writeFile(
      path.join(cwd, "pnpm-workspace.yaml"),
      `allowBuilds:\n  node@runtime:${minimumNode}: true\n`,
    );
  }
  await writeFile(
    path.join(cwd, "package.json"),
    JSON.stringify({
      name: "swarmready-pack-fixture",
      private: true,
      type: "module",
      scripts: { lint: "oxlint", runtime: "node --version" },
      ...(manager === "pnpm"
        ? { devEngines: { runtime: { name: "node", version: minimumNode, onFail: "download" } } }
        : {}),
      dependencies: {
        [packageName]: `file:./${archive}`,
        oxlint: "1.97.0",
        "@oxlint/plugins": "1.97.0",
        tsrs: "7.1.0-rc.3",
      },
    }),
  );
  await writeFile(
    path.join(cwd, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true },
    }),
  );
  assertSuccess(
    runCommand(
      manager,
      manager === "npm" ? ["install", "--ignore-scripts", "--no-audit", "--no-fund"] : ["install"],
      cwd,
    ),
  );
  const runtime = runCommand(manager, ["run", "--silent", "runtime"], cwd);
  assertSuccess(runtime);
  assert.equal(runtime.stdout.trim(), manager === "pnpm" ? `v${minimumNode}` : process.version);
  assert.equal(
    (await lstat(path.join(cwd, "node_modules", packageName))).isSymbolicLink(),
    manager === "pnpm",
  );
}

async function verifyPresets(cwd: string, manager: Manager): Promise<void> {
  await writeFile(
    path.join(cwd, "bad.ts"),
    [
      "// eslint-disable-next-line no-alert",
      "export const bad: any = Number(1);",
      "process.kill(-1);",
      "",
    ].join("\n"),
  );
  await writeFile(path.join(cwd, "clean.ts"), "export const clean = 1 === Number(1);\n");

  await writeFile(
    path.join(cwd, "policy.ts"),
    "// oxlint-disable-next-line max-params -- justified by the fixture\n" +
      "export const sum = (a: number, b: number, c: number, d: number, e: number): number => a + b + c + d + e;\n",
  );
  await writeFile(
    path.join(cwd, "typed.ts"),
    "export async function typed(value: number): Promise<void> { await value; }\n",
  );
  await writeFile(path.join(cwd, "mismatch.ts"), 'export const mismatch: number = "wrong";\n');
  const timer = "export const timer = setTimeout(() => {}, 100);\n";
  await writeFile(path.join(cwd, "timer.test.ts"), timer);
  await writeFile(path.join(cwd, "timer.ts"), timer);

  await writeFile(path.join(cwd, "strict.ts"), "export const strict = 1 == Number(1);\n");
  await writeFile(
    path.join(cwd, ".oxlintrc.json"),
    JSON.stringify({
      extends: [
        `./node_modules/${packageName}/presets/base.json`,
        `./node_modules/${packageName}/presets/strict.json`,
      ],
    }),
  );
  assertSuccess(lintFiles(cwd, manager, ["clean.ts"]));
  assertDiagnostic(lintFailures(cwd, manager, ["strict.ts"]), "strict.ts", "eslint(eqeqeq)");

  for (const preset of ["base", "node-cli"]) {
    await configure(cwd, preset);
    const diagnostics = lintFailures(cwd, manager, [
      "bad.ts",
      "policy.ts",
      "typed.ts",
      "timer.test.ts",
    ]);
    assertDiagnostic(diagnostics, "bad.ts", "swarmready(require-suppression-reason)");
    assertDiagnostic(diagnostics, "bad.ts", "typescript(no-explicit-any)");
    const signal = "swarmready(no-direct-process-group-signals)";
    assert.equal(
      diagnostics.some(({ code }) => code === signal),
      preset === "node-cli",
    );
    assert.match(
      assertDiagnostic(diagnostics, "policy.ts", "swarmready(no-policy-suppression)").message,
      /group related parameters into an options object/u,
    );
    assertDiagnostic(diagnostics, "typed.ts", "typescript(await-thenable)");
    assertDiagnostic(diagnostics, "timer.test.ts", "swarmready(no-real-time-sleeps)");
    assertSuccess(lintFiles(cwd, manager, ["clean.ts", "timer.ts"]));
    assertDiagnostic(
      lintFailures(cwd, manager, ["mismatch.ts"]),
      "mismatch.ts",
      "typescript(TS2322)",
    );
    await writeFile(
      path.join(cwd, ".oxlintrc.json"),
      JSON.stringify({
        extends: [`./node_modules/${packageName}/presets/${preset}.json`],
        options: { typeCheck: false },
      }),
    );
    assertSuccess(lintFiles(cwd, manager, ["mismatch.ts"]));
    await writeFile(
      path.join(cwd, ".oxlintrc.json"),
      JSON.stringify({
        extends: [`./node_modules/${packageName}/presets/${preset}.json`],
        options: { typeAware: false, typeCheck: false },
      }),
    );
    assertSuccess(lintFiles(cwd, manager, ["mismatch.ts"]));
  }
}

interface LintDiagnostic {
  code: string;
  filename: string;
  message: string;
}

function lintFailures(cwd: string, manager: Manager, files: string[]): LintDiagnostic[] {
  const result = lintFiles(cwd, manager, files);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.doesNotMatch(output, /Error running JS plugin/u);
  const parsed = JSON.parse(result.stdout) as { diagnostics: LintDiagnostic[] };
  return parsed.diagnostics;
}

function lintFiles(cwd: string, manager: Manager, files: string[]): CommandResult {
  const script = ["--silent", "run", "lint"];
  if (manager === "npm") script.push("--");
  return runCommand(manager, [...script, "--format=json", ...files], cwd);
}

function assertDiagnostic(
  diagnostics: LintDiagnostic[],
  file: string,
  rule: string,
): LintDiagnostic {
  const diagnostic = diagnostics.find(({ filename, code }) => filename === file && code === rule);
  assert.ok(diagnostic, `Expected ${rule} in ${file}: ${JSON.stringify(diagnostics)}`);
  return diagnostic;
}

if (process.env.SWARMREADY_PACK_IT === "1") {
  await test("the npm tarball supplies working Oxlint presets to separate consumers", async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "swarmready-pack-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const archive = await pack(root);
    for (const manager of ["npm", "pnpm"] as const) {
      await t.test(manager, async (consumer) => {
        const cwd = await mkdtemp(path.join(root, `${manager}-`));
        await copyFile(path.join(root, archive), path.join(cwd, archive));
        await installConsumer(cwd, archive, manager);
        const catalog = await readFile(
          path.join(cwd, "node_modules", packageName, "catalog.md"),
          "utf8",
        );
        const pkgManifest = JSON.parse(
          await readFile(path.join(cwd, "node_modules", packageName, "package.json"), "utf8"),
        ) as { version: string };
        const { entries, errors } = await readCatalog(repositoryRoot());
        assert.deepEqual(errors, []);
        const ids = [...catalog.matchAll(/^\| \[([^\]]+)\]\(/gmu)].map((match) => match[1]);
        assert.equal(ids.length, entries.length);
        assert.deepEqual(new Set(ids), new Set(entries.map(({ id }) => id)));
        assert.match(
          catalog,
          new RegExp(
            `https://github\\.com/swarm-ax/swarmready/blob/v${pkgManifest.version.replaceAll(".", "\\.")}/rules/`,
            "u",
          ),
        );
        assert.doesNotMatch(catalog, /\/blob\/main\//u);
        await verifyPackedContents(path.join(cwd, "node_modules", packageName));
        await verifyPresets(cwd, manager);
        await configure(cwd, "base");
        for (const extension of ["vue", "svelte", "astro"]) {
          const fixture = `fixture.${extension}`;
          await writeFile(path.join(cwd, fixture), `<script>\n/* oxlint-disable */\n</script>\n`);
          const result = runCommand(
            path.join(cwd, "node_modules", ".bin", "oxlint"),
            ["--format=json", fixture],
            cwd,
          );
          assert.equal(result.status, 1, result.stdout + result.stderr);
          const output = JSON.parse(result.stdout) as { diagnostics: { message: string }[] };
          assert.ok(
            output.diagnostics.some(({ message }) => message.includes("in the <script> block")),
            result.stdout,
          );
        }
        if (manager === "npm") await verifySuppressionGuards(cwd, consumer);
      });
    }
  });
}
