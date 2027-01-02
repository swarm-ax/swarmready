import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { killActiveCommandGroups, runCommandAsync } from "../../tools/git.ts";
import { checkNativeIr } from "./native/check-ir.ts";

function targets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(targets);
}

function nativeFlags(entry: string): string[] {
  const flags = ["--node-islands", "off"];
  // CLI aliases import the same worktree router. scriptc reports unbound
  // manifest functions as divergences for standalone library entries.
  if (/^(?:src\/(?:cli\.ts$|aliases\/)|native-(?:posix-)?probe\.ts$)/u.test(entry))
    flags.push("--ffi", "native/ffi.coverage.json");
  return flags;
}

// Gate every compiled bin and export, plus native-*probe.ts files that reach
// shared helpers no entry uses yet. dist/<path>.js maps to src/<path>.ts, and
// .mjs/.cjs map to .mts/.cts.
export function nativeEntries(dir: string): { entries: string[]; problems: string[] } {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    bin?: unknown;
    exports?: unknown;
  };
  const entries = new Set<string>();
  const problems: string[] = [];
  for (const target of [...targets(manifest.bin), ...targets(manifest.exports)]) {
    const path = target.replace(/^\.\//u, "");
    if (!/\.[cm]?js$/u.test(path)) continue;
    const match = /^dist\/(.+)\.([cm]?)js$/u.exec(path);
    if (match === null) {
      problems.push(
        "package.json target " + target + " has no source mapping. Point it at dist/<path>.js.",
      );
      continue;
    }
    const entry = "src/" + match[1] + "." + match[2] + "ts";
    if (existsSync(join(dir, entry))) entries.add(entry);
    else
      problems.push(
        "package.json target " + target + " needs " + entry + ". Add it or fix the target.",
      );
  }
  for (const name of readdirSync(dir)) if (/^native-.*probe\.ts$/u.test(name)) entries.add(name);
  return { entries: [...entries].sort(), problems };
}

// pnpm can restore scriptc from its side-effects cache without rerunning the
// postinstall that marks these compiler helpers executable.
export function scriptcProblems(dir: string): { compiler: string; problems: string[] } {
  const bin = join(
    dirname(createRequire(join(dir, "package.json")).resolve("scriptc/package.json")),
    "bin",
  );
  const compiler = join(bin, "scriptc.exe");
  let manifest: { ts7?: string; tsc_ts?: string; llvm_package?: string };
  try {
    manifest = JSON.parse(readFileSync(compiler + ".json", "utf8")) as typeof manifest;
  } catch {
    return { compiler, problems: ["scriptc is not installed. Run pnpm rebuild scriptc"] };
  }
  const helpers = [compiler, manifest.ts7, manifest.tsc_ts];
  if (manifest.llvm_package !== undefined)
    for (const tool of ["scriptc-llvm-codegen", "scriptc-comptime"])
      helpers.push(join(manifest.llvm_package, "bin", tool));
  const problems: string[] = [];
  for (const helper of helpers) {
    if (helper === undefined) continue;
    const path = resolve(bin, helper);
    try {
      accessSync(path, constants.X_OK);
    } catch {
      problems.push(path + " is not executable. Run pnpm rebuild scriptc");
    }
  }
  return { compiler, problems };
}

// Only these exact wrappers call the same main() already reached by the audited
// CLI with arbitrary argv. A changed CLI or wrapper gets independent IR again.
export function irEntries(dir: string, entries: string[]): Set<string> {
  const selected = new Set(entries);
  if (!selected.has("src/cli.ts")) return selected;
  const cli = readFileSync(join(dir, "src/cli.ts"));
  if (
    createHash("sha256").update(cli).digest("hex") !==
    "0b188ecca1fd4416ea6ab9efd9fa0f8f4cb1f3d96033dab0e51f803996c04f17"
  )
    return selected;
  for (const entry of entries) {
    const alias = /^src\/aliases\/([a-z-]+)\.ts$/u.exec(entry)?.[1];
    if (alias === undefined) continue;
    const wrapper = `#!/usr/bin/env node
// Package managers may install bins as shims that hide the invoked name, so
// each alias gets its own entry instead of relying on argv[1].
import { main } from "../main.ts";

await main(["${alias}", ...process.argv.slice(2)]);
`;
    if (readFileSync(join(dir, entry), "utf8") === wrapper) selected.delete(entry);
  }
  return selected;
}

if (import.meta.main) {
  const dir = import.meta.dirname;
  const { compiler, problems } = scriptcProblems(dir);
  const { entries, problems: targetProblems } = nativeEntries(dir);
  problems.push(...targetProblems);
  if (problems.length === 0) {
    const selected = irEntries(dir, entries);
    const sources = new Map<string, string>();
    let cancelled = false;
    function stop(code: number) {
      cancelled = true;
      process.exitCode = code;
      killActiveCommandGroups();
    }
    process.on("SIGINT", () => stop(130));
    process.on("SIGTERM", () => stop(143));
    const results = await Promise.all(
      entries.map(async (entry) => {
        const flags = nativeFlags(entry);
        const result = await runCommandAsync(
          compiler,
          ["coverage", entry, ...flags, "--fail-on", "divergences"],
          dir,
          600_000,
        );
        const irProblems =
          !cancelled && result.status === 0 && selected.has(entry)
            ? await checkNativeIr(compiler, dir, entry, flags, sources)
            : [];
        return { result, irProblems };
      }),
    );
    for (const [index, { result, irProblems }] of results.entries()) {
      if (process.exitCode === 130 || process.exitCode === 143) break;
      problems.push(...irProblems);
      if (result.status === 0) continue;
      const entry = entries[index] ?? "";
      const output = (result.stdout + result.stderr).trim().split("\n");
      const findings = output.filter((line) => /^\s*(?:×|at |hint:)/u.test(line));
      problems.push(
        [
          entry +
            " fails native coverage. Reproduce: pnpm --filter @swarm-ax/swarmready-tools exec scriptc coverage " +
            entry +
            " " +
            nativeFlags(entry).join(" ") +
            " --fail-on divergences",
          ...(findings.length > 0 ? findings : output),
        ].join("\n"),
      );
    }
  }
  for (const problem of new Set(problems)) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
