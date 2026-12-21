import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runCommand } from "../../../../tools/git.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const alias = fileURLToPath(new URL("../aliases/hotspots.ts", import.meta.url));

const invocations = [
  { name: "multicall", entry: cli, prefix: ["hotspots"] },
  { name: "alias", entry: alias, prefix: [] },
] as const;

async function fixture(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "swarmready-tools-hotspots-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  function git(args: string[], date = "2026-01-04T04:00:00Z"): void {
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  }

  async function commit(day: string, hour: string, files: string[]): Promise<void> {
    const contents: Record<string, string> = {
      "items.yaml": `- id: item-${day}-${hour}\n`,
      "src/index.ts": `export * from "./module-${day}-${hour}.js";\n`,
      "items.json": `[\n  { "path": "item-${day}-${hour}" }\n]\n`,
      "pretty.json": JSON.stringify([{ id: `item-${day}-${hour}` }], null, 2),
      "nested.json": `[\n  ["${day} ${hour}"]\n]\n`,
      "brackets.yml": `value:\n  [${day}, ${hour}]\n`,
      ".github/actions/example/action.yml": `runs:\n  steps:\n    - id: compare\n      run: |\n        [[ ${day} = ${hour} ]]\n`,
      ".github/workflows/validate.yml": `jobs:\n  test:\n    steps:\n      - run: |\n          [[ -n "${day} ${hour}" ]]\n`,
      "settings.json": JSON.stringify({ updated: `${day} ${hour}` }),
    };
    for (const file of files) {
      await writeFile(join(cwd, file), contents[file] ?? `${day} ${hour}\n`);
    }
    git(["add", "--all"]);
    git(
      ["commit", "--allow-empty", "-q", "-m", `change ${day} ${hour}`],
      `2026-01-${day}T${hour}:00:00Z`,
    );
  }

  git(["init", "-q", "-b", "trunk"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "user.email", "noreply@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", ".git/no-hooks"]);
  await mkdir(join(cwd, "src"));
  await mkdir(join(cwd, ".github", "workflows"), { recursive: true });
  await mkdir(join(cwd, ".github", "actions", "example"), { recursive: true });
  await writeFile(join(cwd, ".gitattributes"), "generated.txt linguist-generated=true\n");
  const shared = [
    "registry.ts",
    "src/index.ts",
    "items.yaml",
    "items.json",
    "pretty.json",
    "lint-baseline.json",
  ];
  const ordinary = [
    ".github/workflows/validate.yml",
    "ordinary\nname.ts",
    "settings.json",
    "workspace.test.ts",
    "nested.json",
    "brackets.yml",
    ".github/actions/example/action.yml",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lockb",
    "Cargo.lock",
    "go.sum",
    "generated.txt",
  ];
  await commit("01", "00", ["spaced.ts", ...ordinary]);
  await commit("04", "00", ["spaced.ts", ...shared, ...ordinary]);
  git(["switch", "-q", "-c", "feature"]);
  await commit("04", "01", ["feature.ts", ...shared]);
  await commit("04", "02", ["feature.ts", ...shared]);
  await commit("04", "03", ["feature.ts", ...shared]);
  git(["switch", "-q", "trunk"]);
  git(["merge", "--no-ff", "-q", "feature", "-m", "merge feature"]);
  await commit("04", "05", ["spaced.ts", ...shared, ...ordinary]);
  await commit("04", "06", ["scratch.ts", ...shared, ...ordinary]);
  await rm(join(cwd, "scratch.ts"));
  await commit("04", "07", ["items.yaml", ...ordinary]);
  await commit("04", "08", ["settings.json"]);
  await commit("04", "09", ["settings.json"]);
  git(["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
  git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
  git(["switch", "-q", "feature"]);
  await writeFile(join(cwd, "scratch.ts"), "untracked");

  return cwd;
}

await test("reports first-parent bursts, prioritizes shared edit points, and emits v1 JSON envelopes", async (t) => {
  const cwd = await fixture(t);
  for (const invocation of invocations) {
    const check = (args: string[], workingDir = cwd) =>
      runCommand(process.execPath, [invocation.entry, ...invocation.prefix, ...args], workingDir);
    const advisory = check([]);
    assert.equal(advisory.status, 0, `${invocation.name}: ${advisory.stderr}`);
    assert.equal(advisory.stderr, "");
    const lines = advisory.stdout.trimEnd().split("\n");
    assert.equal(lines[0]?.startsWith('"settings.json": 6 commits'), true);
    for (const name of ["nested.json", "brackets.yml", ".github/actions/example/action.yml"]) {
      assert.match(
        lines.find((line) => line.startsWith(JSON.stringify(name))) ?? "",
        /If independent items/u,
      );
    }
    for (const name of [
      "pnpm-lock.yaml",
      "package-lock.json",
      "yarn.lock",
      "bun.lockb",
      "Cargo.lock",
      "go.sum",
      "generated.txt",
    ]) {
      assert.equal(
        lines.some((line) => line.startsWith(JSON.stringify(name))),
        false,
        name,
      );
    }
    assert.match(advisory.stdout, /"items.json": 4 commits.*independently edited entries/u);
    assert.match(advisory.stdout, /"pretty.json": 4 commits.*independently edited entries/u);
    assert.ok(
      lines.findIndex((line) => line.startsWith('"items.json"')) <
        lines.findIndex((line) => line.startsWith('"workspace.test.ts"')),
    );
    assert.match(advisory.stdout, /"items.yaml": 5 commits/u);
    assert.match(advisory.stdout, /"lint-baseline.json": 4 commits.*one fragment per source file/u);
    assert.match(advisory.stdout, /"src\/index.ts": 4 commits.*import directly/u);
    assert.match(advisory.stdout, /"workspace.test.ts": 4 commits.*responsibility/u);
    assert.match(
      advisory.stdout,
      /"\.github\/workflows\/validate.yml": 4 commits[^\n]*If independent items/u,
    );
    assert.equal(check(["--blocking"]).status, 1);
    assert.deepEqual(check(["--interval-hours", "1", "--min-touches", "5", "--blocking"]), {
      status: 0,
      stdout: "",
      stderr: "",
    });
    assert.equal(check(["--limit", "3"]).stdout, "");
    assert.equal(check(["--ref", "trunk"]).stdout, advisory.stdout);
    assert.equal(check([], join(cwd, "src")).stdout, advisory.stdout);
    assert.equal(check(["--min-touches", "2"]).stdout.includes("scratch.ts"), false);
    assert.equal(check(["--min-touches", "3"]).stdout.includes("spaced.ts"), false);
    assert.equal(check(["--ref=--all"]).status, 2);
    assert.equal(check(["--limit", "0"]).status, 2);

    const jsonFindings = check(["--json"]);
    assert.equal(jsonFindings.status, 0);
    assert.equal(jsonFindings.stderr, "");
    const parsed = JSON.parse(jsonFindings.stdout) as {
      schema: number;
      ok: boolean;
      command: string;
      data: {
        findings: { path: string; count: number; intervalHours: number; message: string }[];
        intervalHours: number;
        blocking: boolean;
      };
      warnings: unknown[];
      error: null;
    };
    assert.equal(parsed.schema, 1);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, "swarmready hotspots");
    assert.equal(parsed.data.intervalHours, 48);
    assert.equal(parsed.data.blocking, false);
    const [first] = parsed.data.findings;
    assert.ok(first !== undefined);
    assert.equal(first.path, "settings.json");
    assert.equal(first.count, 6);
    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.error, null);

    const jsonEmpty = check(["--interval-hours", "1", "--min-touches", "5", "--json"]);
    assert.equal(jsonEmpty.status, 0);
    assert.equal(jsonEmpty.stderr, "");
    assert.deepEqual(JSON.parse(jsonEmpty.stdout), {
      schema: 1,
      ok: true,
      command: "swarmready hotspots",
      data: { findings: [], intervalHours: 1, blocking: false },
      warnings: [],
      error: null,
    });

    const jsonErr = check(["--limit", "0", "--json"]);
    assert.equal(jsonErr.status, 2);
    assert.equal(jsonErr.stderr, "");
    const errEnv = JSON.parse(jsonErr.stdout) as {
      ok: boolean;
      command: string;
      error: { code: string; message: string };
    };
    assert.equal(errEnv.ok, false);
    assert.equal(errEnv.command, "swarmready hotspots");
    assert.equal(errEnv.error.code, "HOTSPOTS_USAGE");
    assert.match(errEnv.error.message, /^swarmready-hotspots: Pass a positive integer/u);
  }
});

await test("rejects a window that includes a shallow first-parent boundary", async (t) => {
  const full = await fixture(t);
  const shallow = await mkdtemp(join(tmpdir(), "swarmready-tools-hotspots-shallow-"));
  t.after(() => rm(shallow, { recursive: true, force: true }));
  const clone = runCommand(
    "git",
    ["clone", "--quiet", "--branch", "trunk", "--depth", "2", pathToFileURL(full).href, shallow],
    full,
  );
  assert.equal(clone.status, 0, clone.stderr);

  const check = (cwd: string, limit: string) =>
    runCommand(
      process.execPath,
      [cli, "hotspots", "--ref", "trunk", "--limit", limit, "--min-touches", "1"],
      cwd,
    );
  const complete = check(full, "1");
  assert.equal(complete.status, 0, complete.stderr);
  assert.deepEqual(check(shallow, "1"), complete);
  for (const limit of ["2", "3"]) {
    const incomplete = check(shallow, limit);
    assert.equal(incomplete.status, 2);
    assert.equal(incomplete.stdout, "");
    assert.match(incomplete.stderr, /^swarmready-hotspots: [^\n]*git fetch --deepen=<n>[^\n]*\n$/u);
  }
});

await test("preserves distinct path identities when filenames contain CSI/control characters", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "swarmready-tools-hotspots-csi-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const cleanFile = "AB.txt";
  const csiFile = "A\u009b31mB.txt";

  function git(args: string[], date: string): void {
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  }

  git(["init", "-q", "-b", "main"], "2026-01-01T00:00:00Z");
  git(["config", "user.name", "Fixture"], "2026-01-01T00:00:00Z");
  git(["config", "user.email", "noreply@example.invalid"], "2026-01-01T00:00:00Z");
  git(["config", "commit.gpgsign", "false"], "2026-01-01T00:00:00Z");
  git(["config", "core.hooksPath", ".git/no-hooks"], "2026-01-01T00:00:00Z");

  for (let i = 1; i <= 4; i += 1) {
    const date = `2026-01-04T0${i}:00:00Z`;
    await writeFile(join(cwd, cleanFile), `clean ${i}\n`);
    await writeFile(join(cwd, csiFile), `csi ${i}\n`);
    git(["add", "--all"], date);
    git(["commit", "-q", "-m", `change ${i}`], date);
  }

  for (const invocation of invocations) {
    const human = runCommand(
      process.execPath,
      [invocation.entry, ...invocation.prefix, "--ref", "main"],
      cwd,
    );
    assert.equal(human.status, 0, `${invocation.name}: ${human.stderr}`);
    assert.equal(human.stderr, "");
    assert.ok(!human.stdout.includes("\u009b"), human.stdout);
    const lines = human.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2, human.stdout);
    const labels = lines.map((line) => {
      const sep = line.indexOf(": ");
      assert.ok(sep > 0, line);
      return line.slice(0, sep);
    });
    assert.deepEqual([...labels].sort(), ['"AB.txt"', '"A\\u009b31mB.txt"'].sort());
    assert.deepEqual(
      labels.map((label) => JSON.parse(label) as string).sort(),
      [cleanFile, csiFile].sort(),
    );

    const json = runCommand(
      process.execPath,
      [invocation.entry, ...invocation.prefix, "--ref", "main", "--json"],
      cwd,
    );
    assert.equal(json.status, 0, `${invocation.name}: ${json.stderr}`);
    assert.equal(json.stderr, "");
    const parsed = JSON.parse(json.stdout) as {
      ok: boolean;
      data: { findings: { path: string; count: number }[] };
    };
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.data.findings.map((finding) => finding.path).sort(),
      [cleanFile, csiFile].sort(),
    );
  }
});
