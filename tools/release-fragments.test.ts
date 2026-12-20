import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "./git.ts";
import { parseFragment } from "./release-fragment-parser.ts";

const manifest = "packages/swarmready/package.json";
const initialChangelog = "# Changelog\n\n## 0.2.1\n\n### Fixed\n\n- Prior fix.\n";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "swarmready-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function git(...args: string[]) {
    const result = runCommand("git", args, root);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function write(file: string, content: string) {
    writeFileSync(path.join(root, file), content);
  }
  function commit() {
    git("add", ".");
    git("commit", "-qm", "Fixture");
  }
  function cli(...args: string[]) {
    return runCommand(process.execPath, ["tools/release-fragments.ts", ...args], root);
  }
  function ok(...args: string[]) {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout.trim();
  }
  function fails(message: RegExp, ...args: string[]) {
    const result = cli(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.match(result.stderr, message);
    return result.stderr.trim();
  }
  mkdirSync(path.join(root, "tools"));
  for (const file of [
    "release-fragments.ts",
    "release-fragment-parser.ts",
    "release-inputs.ts",
    "package-assets.ts",
    "git.ts",
    "diagnostic.ts",
  ])
    cpSync(new URL(file, import.meta.url), path.join(root, "tools", file));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    path.join(root, "node_modules"),
    "dir",
  );
  mkdirSync(path.join(root, "packages/swarmready"), { recursive: true });
  write("package.json", '{"type":"module"}\n');
  write(manifest, '{\n  "version": "0.2.1"\n}\n');
  write("CHANGELOG.md", initialChangelog);
  git("init", "-qb", "main");
  git("config", "user.email", "fixture@localhost");
  git("config", "user.name", "Fixture");
  commit();
  return { root, git, write, commit, ok, fails };
}

await test("stages generated release files and consumed fragments", (t) => {
  const { root, commit, ok } = fixture(t);
  const patch = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  const skip = ok(
    "--add",
    "--package",
    "swarmready",
    "skip",
    "Changed",
    "Update internal tooling.",
  );
  commit();

  assert.equal(ok("--prepare"), "0.2.2");
  const status = runCommand("git", ["status", "--porcelain"], root);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(
    status.stdout.trimEnd().split("\n").sort(),
    ["M  CHANGELOG.md", `D  ${patch}`, `D  ${skip}`, `M  ${manifest}`].sort(),
  );
  assert.equal(ok("--base", "HEAD"), "");
});

await test("checks the first merge parent when main advances after the event", (t) => {
  const { git, write, commit, ok, fails } = fixture(t);
  const staleBase = git("rev-parse", "HEAD");
  git("switch", "-qc", "topic");
  write("packages/swarmready/topic.ts", "export {};\n");
  commit();
  git("switch", "main");
  write("packages/swarmready/base.ts", "export {};\n");
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Fix release output.");
  commit();
  git("merge", "--no-ff", "--no-edit", "topic");
  ok("--base", staleBase);
  fails(/missing change fragment\. Run pnpm changes:add/u, "--base", "HEAD^1");
});

await test("requires the pull request merge checkout before using HEAD^1", (t) => {
  const { fails } = fixture(t);
  fails(
    /Expected checkout refs\/pull\/N\/merge with enough depth, or pass --base <ref> explicitly/u,
    "--base",
    "HEAD^1",
  );
});

await test("distinguishes unstaged fragments, hand edits, weakened bumps and invalid skips", (t) => {
  const { git, write, commit, ok, fails } = fixture(t);
  write("packages/swarmready/topic.ts", "export {};\n");
  fails(/missing change fragment/u, "--base", "HEAD");
  fails(/at least three words/u, "--add", "--package", "swarmready", "skip", "Changed", "Tests");
  const skip = ok("--add", "--package", "swarmready", "skip", "Changed", "Tests only changed.");
  fails(/unstaged change fragment.*git add/u, "--base", "HEAD");
  git("add", "--", skip);
  assert.equal(ok("--base", "HEAD"), "");
  write("CHANGELOG.md", `${initialChangelog}\n- Hand edit.\n`);
  fails(
    /packages\/swarmready\/topic\.ts.*node tools\/release-fragments\.ts --prepare/u,
    "--base",
    "HEAD",
  );
  git("restore", "CHANGELOG.md");
  const inherited = ok(
    "--add",
    "--package",
    "swarmready",
    "minor",
    "Added",
    "Add release command.",
  );
  commit();
  write(inherited, "---\nbump: skip\nsection: Changed\n---\n\nTests only changed.\n");
  fails(/pending fragment edited.*git restore/u, "--base", "HEAD");
  git("restore", inherited);
  git("rm", inherited);
  fails(/restore pending fragments/u, "--base", "HEAD");
});

await test("independent fragments merge and produce a deterministic sectioned 0.x release", (t) => {
  const { root, git, commit, ok, fails } = fixture(t);
  git("switch", "-qc", "topic/a");
  const breaking = ok(
    "--add",
    "--package",
    "swarmready",
    "major",
    "Changed",
    "Replace the old API.",
  );
  assert.match(breaking, /^changes\/topic-a-[a-f0-9-]{36}\.md$/u);
  commit();
  git("switch", "-qc", "topic-a", "main");
  const patch = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  assert.notEqual(breaking, patch);
  ok("--add", "--package", "swarmready", "skip", "Changed", "Refactor tests only.");
  commit();
  git("merge", "--no-edit", "topic/a");

  assert.equal(ok("--prepare"), "0.3.0");
  git("add", "-A");
  assert.equal(ok("--base", "HEAD"), "");
  assert.equal(
    readFileSync(path.join(root, "CHANGELOG.md"), "utf8"),
    "# Changelog\n\n## 0.3.0\n\n### Changed\n\n- Replace the old API.\n\n### Fixed\n\n- Repair release output.\n\n" +
      initialChangelog.slice("# Changelog\n\n".length),
  );
  const release = git("diff", "HEAD");
  git("restore", "--source=HEAD", "--staged", "--worktree", ".");
  assert.equal(ok("--prepare"), "0.3.0");
  assert.equal(git("diff", "HEAD"), release);
  writeFileSync(path.join(root, "CHANGELOG.md"), initialChangelog);
  git("add", "-A");
  fails(/CHANGELOG\.md: does not match the generated release/u, "--base", "HEAD");
});

await test("places breaking fragments first within each section in filename order", (t) => {
  const { root, git, write, commit, ok } = fixture(t);
  mkdirSync(path.join(root, "changes"));
  for (const [file, bump, section, body] of [
    ["a-normal", "patch", "Changed", "Normal change first by filename."],
    ["b-breaking", "major", "Changed", "First breaking change."],
    ["c-breaking", "major", "Changed", "Second breaking change."],
    ["d-normal", "minor", "Changed", "Another normal change."],
    ["e-breaking", "major", "Fixed", "Breaking fix stays in section."],
  ])
    write(`changes/${file}.md`, `---\nbump: ${bump}\nsection: ${section}\n---\n\n- ${body}\n`);
  commit();
  ok("--prepare");
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  assert.match(
    changelog,
    /### Changed\n\n- First breaking change\.\n- Second breaking change\.\n- Normal change first by filename\.\n- Another normal change\.\n\n### Fixed\n\n- Breaking fix stays in section\./u,
  );
  git("add", "-A");
  assert.equal(ok("--base", "HEAD"), "");
});

await test("rejects placeholder and malformed release notes in staged fragments", (t) => {
  const { git, write, ok, fails } = fixture(t);
  const file = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  const bodies = [
    "TODO",
    "x",
    "- TODO: Fill later",
    "- tbd give details",
    "- ...",
    "- Repair output <!-- internal -->",
    "- x",
    "- Repair release output.\nSecond line without a bullet",
  ];
  for (const [index, body] of bodies.entries()) {
    const content = `---\nbump: patch\nsection: Fixed\n---\n\n${body}\n`;
    assert.throws(() => parseFragment(file, content), /changelog bullets.*pnpm changes:add/u);
    if (index === 0) {
      write(file, content);
      git("add", "--", file);
      fails(/changelog bullets.*pnpm changes:add/u, "--base", "HEAD");
    }
  }
  write(
    file,
    "---\nbump: patch\nsection: Fixed\n---\n\n- Repair release output.\n\n- Preserve changelog format.\n",
  );
  git("add", "--", file);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("rejects placeholders through changes:add and staged fragment checks", (t) => {
  const { root, git, write, ok, fails } = fixture(t);
  write(
    "package.json",
    '{"type":"module","scripts":{"changes:add":"node tools/release-fragments.ts --add"}}\n',
  );
  const file = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  const summaries = [
    " TODO fix this later",
    "(TODO) fix this later",
    "... and more text",
    "x x x",
    "<div>foo</div>",
    "Fix FIXME later now",
    "XXX repair this later",
    "tbd repair this later",
  ];
  for (const [index, summary] of summaries.entries()) {
    const content = `---\nbump: patch\nsection: Fixed\n---\n\n- ${summary}\n`;
    assert.throws(() => parseFragment(file, content), /changelog bullets.*pnpm changes:add/u);
    assert.throws(
      () =>
        parseFragment(
          file,
          content,
          "Run pnpm changes:add --package swarmready. See RELEASING.md.",
        ),
      /changelog bullets.*pnpm changes:add/u,
    );
    if (index !== 0) continue;
    const added = runCommand(
      "pnpm",
      [
        "--config.verify-deps-before-run=false",
        "changes:add",
        "--package",
        "swarmready",
        "patch",
        "Fixed",
        summary,
      ],
      root,
    );
    assert.notEqual(added.status, 0, summary);
    assert.match(added.stdout + added.stderr, /changelog bullets.*pnpm changes:add/u);
    write(file, content);
    git("add", "--", file);
    fails(/changelog bullets.*pnpm changes:add/u, "--base", "HEAD");
  }
  const summary = "Allow `--base <ref>` for autodetect support.";
  const added = runCommand(
    "pnpm",
    [
      "--config.verify-deps-before-run=false",
      "changes:add",
      "--package",
      "swarmready",
      "patch",
      "Fixed",
      summary,
    ],
    root,
  );
  assert.equal(added.status, 0, added.stderr);
  write(file, `---\nbump: patch\nsection: Fixed\n---\n\n- ${summary}\n`);
  git("add", "--", file);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("diagnoses a stale generated release against the proposed merge parent", (t) => {
  const { git, commit, ok, fails } = fixture(t);
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  commit();
  git("switch", "-qc", "release");
  ok("--prepare");
  commit();
  git("switch", "main");
  ok("--add", "--package", "swarmready", "minor", "Added", "Add release sections.");
  commit();
  const regenerate = /base advanced.*node tools\/release-fragments\.ts --prepare/u;
  git("switch", "release");
  fails(regenerate, "--base", "main");
  git("switch", "main");
  git("merge", "--no-ff", "--no-edit", "release");
  fails(regenerate, "--base", "HEAD^1");
});

await test("points hand-edited release changelogs to the release prepare command", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  commit();
  ok("--prepare");
  write("CHANGELOG.md", `${readFileSync(path.join(root, "CHANGELOG.md"), "utf8")}\n- Hand edit.\n`);
  git("add", "-A");
  const message = fails(
    /CHANGELOG\.md.*node tools\/release-fragments\.ts --prepare/u,
    "--base",
    "HEAD",
  );
  assert.doesNotMatch(message, /pnpm changes:add/u);
  git("restore", "--", "CHANGELOG.md");
});

await test("allows only the 0.5.0 catalog reference correction", (t) => {
  const { git, write, commit, ok, fails } = fixture(t);
  const original =
    "# Changelog\n\n## 0.5.0\n\n- See `rules/<rule-id>.md` and `rules/swarmready/no-internal-barrels.md`.\n";
  write("CHANGELOG.md", original);
  commit();
  const corrected = original
    .replace("`rules/<rule-id>.md`", "`catalog.md`")
    .replace("`rules/swarmready/no-internal-barrels.md`", "`catalog.md`");
  write("CHANGELOG.md", corrected);
  assert.equal(ok("--base", "HEAD"), "");
  write("CHANGELOG.md", corrected + "- Other edit.\n");
  fails(/release PR|node tools\/release-fragments\.ts --prepare/iu, "--base", "HEAD");
  git("restore", "CHANGELOG.md");
});

await test("names unexpected files added to a release and points to the prepare command", (t) => {
  const { root, git, commit, ok, fails } = fixture(t);
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  commit();
  ok("--prepare");
  mkdirSync(path.join(root, "docs"));
  writeFileSync(path.join(root, "docs/adopt.md"), "# Adoption\n");
  git("add", "-A");
  const message = fails(
    /docs\/adopt\.md.*node tools\/release-fragments\.ts --prepare/u,
    "--base",
    "HEAD",
  );
  assert.doesNotMatch(message, /CHANGELOG\.md|pnpm changes:add/u);
});

await test("truncates long branch slugs before appending a UUID", (t) => {
  const { git, ok } = fixture(t);
  git("switch", "-qc", `${"a".repeat(59)}-${"b".repeat(110)}/${"c".repeat(110)}`);
  const file = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  assert.match(file, /^changes\/a{59}-[a-f0-9-]{36}\.md$/u);
});

await test("requires a fragment for root package inputs and configured additional paths", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  const inputs = [
    "LICENSE",
    "tools/package-assets.ts",
    "tsconfig.json",
    "pnpm-workspace.yaml",
    ".nvmrc",
  ];
  for (const file of inputs) if (file !== "tools/package-assets.ts") write(file, "input\n");
  write("release-fragments.json", '{"guarded_paths":["docs/build-input.md","external/"]}\n');
  commit();
  for (const file of [...inputs, "release-fragments.json"]) {
    write(file, readFileSync(path.join(root, file), "utf8") + "\n");
    fails(/missing change fragment/u, "--base", "HEAD");
    git("restore", "--", file);
  }
  write("release-fragments.json", '{"guarded_paths":[]}\n');
  mkdirSync(path.join(root, "docs"));
  write("docs/build-input.md", "custom input\n");
  fails(/missing change fragment/u, "--base", "HEAD");
  git("restore", "release-fragments.json");
  fails(/docs\/build-input\.md: missing change fragment/u, "--base", "HEAD");
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Update build input.");
  git("add", ".");
  assert.equal(ok("--base", "HEAD"), "");
});

await test("allows a root-only Dependabot npm bump and root check scripts", (t) => {
  const { write, commit, ok } = fixture(t);
  write("package.json", rootPackage("4.10.0"));
  write("pnpm-lock.yaml", dependencyLock("4.10.0"));
  commit();
  write("package.json", rootPackage("4.11.0", "node tools/check.ts"));
  write("pnpm-lock.yaml", dependencyLock("4.11.0"));
  assert.equal(ok("--base", "HEAD"), "");
});

await test("explains how to install yaml when inspecting a changed lockfile", (t) => {
  const { root, write, commit, fails } = fixture(t);
  write("pnpm-lock.yaml", dependencyLock("4.10.0"));
  commit();
  write("pnpm-lock.yaml", dependencyLock("4.11.0"));
  rmSync(path.join(root, "node_modules"));
  fails(/pnpm install --frozen-lockfile/u, "--base", "HEAD");
});

function rootPackage(fastCheck: string, check = "node tools/old-check.ts") {
  return JSON.stringify({
    type: "module",
    scripts: { check },
    devDependencies: { "fast-check": fastCheck, tsrs: "7.1.0" },
  });
}

function dependencyLock(fastCheck: string, integrity = "sha512-compiler") {
  return `---
lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      fast-check: {specifier: ${fastCheck}, version: ${fastCheck}}
      tsrs: {specifier: 7.1.0, version: 7.1.0}
  packages/swarmready:
    dependencies:
      example: {specifier: 1.0.0, version: 1.0.0}
packages:
  fast-check@${fastCheck}: {resolution: {integrity: sha512-test}}
  tsrs@7.1.0: {resolution: {integrity: ${integrity}}}
  example@1.0.0: {resolution: {integrity: sha512-example}}
  shared@2.0.0: {resolution: {integrity: sha512-shared}}
snapshots:
  fast-check@${fastCheck}: {dependencies: {shared: 2.0.0}}
  tsrs@7.1.0: {}
  example@1.0.0: {dependencies: {shared: 2.0.0}}
  shared@2.0.0: {}
`;
}

await test("requires a fragment for package contents and resolved build inputs", (t) => {
  const { root, git, write, commit, fails } = fixture(t);
  mkdirSync(path.join(root, "packages/swarmready/presets"));
  write("package.json", rootPackage("4.10.0"));
  write("pnpm-lock.yaml", dependencyLock("4.10.0"));
  commit();
  const cases = [
    [manifest, '{"version":"0.2.1","dependencies":{"example":"2.0.0"}}'],
    ["packages/swarmready/tsconfig.build.json", '{"compilerOptions":{"target":"ES2024"}}'],
    ["packages/swarmready/README.md", "# Installed documentation"],
    ["packages/swarmready/presets/base.json", "{}"],
    ["package.json", rootPackage("4.10.0").replace("7.1.0", "7.2.0")],
    ["pnpm-lock.yaml", dependencyLock("4.10.0", "sha512-other-compiler")],
    ["pnpm-lock.yaml", dependencyLock("4.10.0").replace("sha512-example", "sha512-other")],
    ["pnpm-lock.yaml", dependencyLock("4.11.0").replace("sha512-shared", "sha512-other")],
    ["pnpm-lock.yaml", "lockfileVersion: ["],
    ["package.json", rootPackage("file:./another-tool")],
  ] as const;
  for (const [file, content] of cases) {
    write(file, content);
    fails(/missing change fragment\. Run pnpm changes:add/u, "--base", "HEAD");
    if (file === manifest || !file.startsWith("packages/")) git("restore", "--", file);
    else rmSync(path.join(root, file));
  }
});

await test("corrects a pending fragment through supersedes", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  const original = ok(
    "--add",
    "--package",
    "swarmready",
    "minor",
    "Changed",
    "The strict preset no longer enables it.",
  );
  const other = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair release output.");
  commit();
  write(original, "---\nbump: minor\nsection: Changed\n---\n\n- Edited in place instead.\n");
  git("add", "--", original);
  fails(/pending fragment edited.*changes:add --supersedes/u, "--base", "HEAD");
  git("restore", "--staged", "--worktree", "--", original);
  fails(
    /changes\/missing\.md: not a pending fragment/u,
    "--add",
    "--package",
    "swarmready",
    "--supersedes",
    "changes/missing.md",
    "patch",
    "Fixed",
    "Repair release output.",
  );
  const amend = ok(
    "--add",
    "--package",
    "swarmready",
    "--supersedes",
    original,
    "minor",
    "Changed",
    "No preset enables the rule.",
  );
  assert.match(
    readFileSync(path.join(root, amend), "utf8"),
    new RegExp(`^supersedes: ${original}$`, "mu"),
  );
  git("add", "--", amend);
  assert.equal(ok("--base", "HEAD"), "");
  commit();

  assert.equal(ok("--prepare"), "0.3.0");
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /- No preset enables the rule\./u);
  assert.doesNotMatch(changelog, /no longer enables/u);
  assert.match(changelog, /- Repair release output\./u);
  const status = runCommand("git", ["status", "--porcelain"], root);
  assert.deepEqual(
    status.stdout.trimEnd().split("\n").sort(),
    ["M  CHANGELOG.md", `D  ${amend}`, `D  ${original}`, `D  ${other}`, `M  ${manifest}`].sort(),
  );
  assert.equal(ok("--base", "HEAD"), "");
});

await test("rejects a supersedes target that is not pending", (t) => {
  const { root, git, write, fails } = fixture(t);
  mkdirSync(path.join(root, "changes"));
  const file = "changes/amend.md";
  for (const target of ["changes/missing.md", file, "README.md"]) {
    write(
      file,
      `---\nbump: patch\nsection: Fixed\nsupersedes: ${target}\n---\n\n- Repair release output.\n`,
    );
    git("add", "--", file);
    fails(/supersedes/u, "--base", "HEAD");
  }
});

await test("rejects skip amendments and supersedes loops", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  const original = ok(
    "--add",
    "--package",
    "swarmready",
    "minor",
    "Changed",
    "Original release wording here.",
  );
  commit();
  fails(
    /must use patch, minor, or major.*omit supersedes/u,
    "--add",
    "--package",
    "swarmready",
    "--supersedes",
    original,
    "skip",
    "Changed",
    "Skip the original note.",
  );
  mkdirSync(path.join(root, "changes"), { recursive: true });
  write(
    "changes/a.md",
    "---\nbump: minor\nsection: Changed\nsupersedes: changes/b.md\n---\n\n- First looping note here.\n",
  );
  write(
    "changes/b.md",
    "---\nbump: patch\nsection: Fixed\nsupersedes: changes/a.md\n---\n\n- Second looping note here.\n",
  );
  git("add", "--", "changes/a.md", "changes/b.md");
  fails(/changes\/a\.md: supersedes chain loops/u, "--base", "HEAD");
});

await test("rejects an amendment whose target a release consumed first", (t) => {
  const { git, commit, ok, fails } = fixture(t);
  const original = ok(
    "--add",
    "--package",
    "swarmready",
    "minor",
    "Changed",
    "Original release wording here.",
  );
  commit();
  git("switch", "-qc", "amend");
  ok(
    "--add",
    "--package",
    "swarmready",
    "--supersedes",
    original,
    "minor",
    "Changed",
    "Corrected release wording here.",
  );
  commit();
  git("switch", "main");
  ok("--prepare");
  commit();
  git("merge", "--no-ff", "--no-edit", "amend");
  fails(new RegExp(`supersedes ${original}, which is not pending`, "u"), "--base", "HEAD~1");
});

await test("rejects a fragment that a release already consumed", (t) => {
  const { git, commit, ok, fails } = fixture(t);
  git("switch", "-qc", "first");
  const original = ok(
    "--add",
    "--package",
    "swarmready",
    "minor",
    "Changed",
    "Original release wording here.",
  );
  commit();
  git("switch", "-qc", "stacked");
  ok(
    "--add",
    "--package",
    "swarmready",
    "--supersedes",
    original,
    "minor",
    "Changed",
    "Corrected release wording here.",
  );
  commit();
  git("switch", "main");
  git("merge", "--squash", "first");
  git("commit", "-qm", "Squash first");
  ok("--prepare");
  commit();
  git("merge", "--no-ff", "--no-edit", "stacked");
  fails(new RegExp(`${original}: already deleted by commit`, "u"), "--base", "HEAD~1");
});

const toolsManifest = "packages/swarmready-tools/package.json";
const toolsChangelog = "packages/swarmready-tools/CHANGELOG.md";

function addToolsPackage(root: string, write: (file: string, content: string) => void) {
  mkdirSync(path.join(root, "packages/swarmready-tools"));
  write(toolsManifest, '{\n  "version": "1.0.0"\n}\n');
}

await test("infers a single package from committed and untracked branch paths", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  const args = ["--add", "patch", "Fixed", "Repair release output."];
  fails(/pnpm changes:add --package <swarmready\|swarmready-tools>/u, ...args);
  mkdirSync(path.join(root, "docs"));
  write("docs/adopt.md", "# Adoption\n");
  fails(/Touched directories: docs\/.*pnpm changes:add --package/u, ...args);
  fails(
    /--package does not apply to --base.*release-fragments\.ts --base <commit>/u,
    "--base",
    "HEAD",
    "--package",
    "swarmready",
  );
  git("switch", "-qc", "topic");
  addToolsPackage(root, write);
  commit();
  const note = ok(...args);
  assert.match(readFileSync(path.join(root, note), "utf8"), /^package: swarmready-tools$/mu);
  git("add", "--", note);
  assert.equal(ok("--base", "main"), "");

  write("packages/swarmready/topic.ts", "export {};\n");
  fails(
    /Touched directories: packages\/swarmready\/, packages\/swarmready-tools\/.*pnpm changes:add --package/u,
    ...args,
  );
  fails(
    /packages\/swarmready\/topic\.ts: missing change fragment.*--package swarmready /u,
    "--base",
    "main",
  );
  const pluginNote = ok("--package", "swarmready", ...args);
  git("add", "--", pluginNote);
  assert.equal(ok("--base", "main"), "");
});

await test("requires a tools fragment for changes to the shared package-assets script", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  write("LICENSE", "License\n");
  commit();
  write(
    "tools/package-assets.ts",
    readFileSync(path.join(root, "tools/package-assets.ts"), "utf8") + "\n",
  );
  const note = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair package staging.");
  git("add", "--", note);
  fails(
    /tools\/package-assets\.ts: missing change fragment.*--package swarmready-tools /u,
    "--base",
    "HEAD",
  );
  git("restore", "--", "tools/package-assets.ts");
  write("LICENSE", "Updated license\n");
  fails(/LICENSE: missing change fragment.*--package swarmready-tools /u, "--base", "HEAD");
  const toolsNote = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "skip",
    "Changed",
    "Update shared license.",
  );
  git("add", "--", toolsNote);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("requires a tools fragment when adding the tools package with a legacy fragment", (t) => {
  const { root, git, write, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  mkdirSync(path.join(root, "changes"));
  write(
    "changes/legacy.md",
    "---\nbump: patch\nsection: Fixed\n---\n\n- Add first tools package.\n",
  );
  git("add", "--", toolsManifest, "changes/legacy.md");
  fails(
    /packages\/swarmready-tools\/package\.json: missing change fragment.*--package swarmready-tools /u,
    "--base",
    "HEAD",
  );
  const tools = ok("--add", "patch", "Fixed", "Add first tools package.");
  git("add", "--", tools);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("prepares and validates independent releases with a lazy tools changelog", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  const plugin = ok("--add", "--package", "swarmready", "major", "Changed", "Replace legacy API.");
  write(plugin, "---\nbump: major\nsection: Changed\n---\n\n- Replace legacy API.\n");
  const tools = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "patch",
    "Fixed",
    "Repair tools output.",
  );
  commit();

  assert.equal(ok("--prepare", "--package", "swarmready-tools"), "1.0.1");
  assert.deepEqual(
    git("status", "--porcelain").split("\n").sort(),
    [`D  ${tools}`, `A  ${toolsChangelog}`, `M  ${toolsManifest}`].sort(),
  );
  assert.equal(
    readFileSync(path.join(root, toolsChangelog), "utf8"),
    "# Changelog\n\n## 1.0.1\n\n### Fixed\n\n- Repair tools output.\n",
  );
  assert.equal(ok("--base", "HEAD"), "");
  git("rm", "--", plugin);
  fails(/unexpected file.*--prepare --package swarmready-tools/u, "--base", "HEAD");
  git("restore", "--staged", "--worktree", "--", plugin);
  commit();

  assert.equal(ok("--prepare"), "0.3.0");
  assert.match(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), /Replace legacy API/u);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("requires notes only for packages that can reach a changed lockfile entry", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  const lock = dependencyLock("4.10.0")
    .replace(
      "\npackages:\n",
      `\n  packages/swarmready-tools:
    devDependencies:
      tools-build: {specifier: 1.0.0, version: 1.0.0}
packages:
  tools-build@1.0.0: {resolution: {integrity: sha512-tools}}
`,
    )
    .replace(
      "\nsnapshots:\n",
      "\nsnapshots:\n  tools-build@1.0.0: {dependencies: {shared: 2.0.0}}\n",
    );
  write("pnpm-lock.yaml", lock);
  commit();
  const note = (name: string) =>
    ok("--add", "--package", name, "skip", "Changed", "Update package build dependencies.");

  write("pnpm-lock.yaml", lock.replace("sha512-tools", "sha512-new-tools"));
  fails(/pnpm-lock\.yaml: missing change fragment.*--package swarmready-tools /u, "--base", "HEAD");
  git("add", "--", note("swarmready-tools"));
  assert.equal(ok("--base", "HEAD"), "");
  write("pnpm-lock.yaml", lock.replace("sha512-shared", "sha512-new-shared"));
  fails(/pnpm-lock\.yaml: missing change fragment.*--package swarmready /u, "--base", "HEAD");
  git("add", "--", note("swarmready"));
  assert.equal(ok("--base", "HEAD"), "");
});

await test("rejects cross-package amendments from the CLI and staged files", (t) => {
  const { git, write, commit, ok, fails } = fixture(t);
  const note = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair plugin output.");
  commit();
  fails(
    /from another package.*pnpm changes:add --package swarmready --supersedes changes\//u,
    "--add",
    "--package",
    "swarmready-tools",
    "--supersedes",
    note,
    "patch",
    "Fixed",
    "Repair tools output.",
  );
  const amendment = "changes/amend.md";
  write(
    amendment,
    `---\npackage: swarmready-tools\nbump: patch\nsection: Fixed\nsupersedes: ${note}\n---\n\n- Repair tools output.\n`,
  );
  git("add", "--", amendment);
  fails(/from another package.*Set package: swarmready/u, "--base", "HEAD");
});

await test("cleans up skips for one package alongside pending notes for the other", (t) => {
  const { git, commit, ok, fails } = fixture(t);
  const plugin = ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair plugin output.");
  const skip = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "skip",
    "Changed",
    "Update internal tooling.",
  );
  commit();
  fails(/Releasable fragments are pending for swarmready\./u, "--consume-skips");
  assert.equal(ok("--consume-skips", "--package", "swarmready-tools"), "");
  assert.equal(git("status", "--porcelain"), `D  ${skip}`);
  assert.equal(ok("--base", "HEAD"), "");
  git("rm", "--", plugin);
  fails(/restore pending fragments/u, "--base", "HEAD");
});

await test("validates a tools release after a concurrent plugin release lands", (t) => {
  const { root, git, write, commit, ok } = fixture(t);
  addToolsPackage(root, write);
  ok("--add", "--package", "swarmready", "patch", "Fixed", "Repair plugin output.");
  ok("--add", "--package", "swarmready-tools", "patch", "Fixed", "Repair tools output.");
  commit();
  git("switch", "-qc", "tools-release");
  ok("--prepare", "--package", "swarmready-tools");
  commit();
  git("switch", "main");
  ok("--prepare", "--package", "swarmready");
  commit();
  git("merge", "--no-ff", "--no-edit", "tools-release");
  assert.equal(ok("--base", "HEAD^1"), "");
});

await test("limits the guarded-path config and its entries to swarmready", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  write("release-fragments.json", '{"guarded_paths":["extra-build-input.json"]}\n');
  commit();
  write("extra-build-input.json", "{}\n");
  fails(
    /extra-build-input\.json: missing change fragment.*--package swarmready /u,
    "--base",
    "HEAD",
  );
  write("release-fragments.json", '{"guarded_paths":[]}\n');
  const note = ok(
    "--add",
    "--package",
    "swarmready",
    "skip",
    "Changed",
    "Update plugin build configuration.",
  );
  git("add", "--", note);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("guards changes in the pnpm bootstrap document for both packages", (t) => {
  const { root, git, write, commit, ok, fails } = fixture(t);
  addToolsPackage(root, write);
  const bootstrap = (version: string) => `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: {specifier: ${version}, version: ${version}}
packages:
  pnpm@${version}: {resolution: {integrity: sha512-pnpm}}
snapshots:
  pnpm@${version}: {}
`;
  const workspace = (tool: string) =>
    dependencyLock(tool).replace("\npackages:\n", "\n  packages/swarmready-tools: {}\npackages:\n");
  write("pnpm-lock.yaml", bootstrap("12.29.0") + workspace("4.10.0"));
  commit();
  write("pnpm-lock.yaml", bootstrap("12.29.0") + workspace("4.11.0"));
  assert.equal(ok("--base", "HEAD"), "");
  write("pnpm-lock.yaml", bootstrap("12.30.0") + workspace("4.11.0"));
  fails(/pnpm-lock\.yaml: missing change fragment.*--package swarmready /u, "--base", "HEAD");
  const plugin = ok(
    "--add",
    "--package",
    "swarmready",
    "skip",
    "Changed",
    "Update pnpm bootstrap version.",
  );
  git("add", "--", plugin);
  fails(/pnpm-lock\.yaml: missing change fragment.*--package swarmready-tools /u, "--base", "HEAD");
  const tools = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "skip",
    "Changed",
    "Update pnpm bootstrap version.",
  );
  git("add", "--", tools);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("infers the package from the superseded fragment without package changes", (t) => {
  const { root, git, commit, ok, fails } = fixture(t);
  const target = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "patch",
    "Fixed",
    "Repair tools output.",
  );
  commit();
  fails(/pnpm changes:add --supersedes changes\//u, "--add", "--supersedes", target, "patch");
  fails(
    /changelog bullets.*pnpm changes:add --supersedes changes\//u,
    "--add",
    "--supersedes",
    target,
    "patch",
    "Fixed",
    "TODO fill later",
  );
  const amendment = ok(
    "--add",
    "--supersedes",
    target,
    "patch",
    "Fixed",
    "Correct tools release wording.",
  );
  assert.match(readFileSync(path.join(root, amendment), "utf8"), /^package: swarmready-tools$/mu);
  git("add", "--", amendment);
  assert.equal(ok("--base", "HEAD"), "");
});

await test("reports a separate cleanup command when a PR deletes skips from both packages", (t) => {
  const { git, commit, ok, fails } = fixture(t);
  const sw = ok("--add", "--package", "swarmready", "skip", "Changed", "Refactor plugin tests.");
  const tools = ok(
    "--add",
    "--package",
    "swarmready-tools",
    "skip",
    "Changed",
    "Refactor tools tests.",
  );
  commit();
  git("rm", "--", sw, tools);
  fails(/--consume-skips --package <name> in a separate PR per package/u, "--base", "HEAD");
});
