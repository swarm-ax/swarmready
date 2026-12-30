import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, inspectGit, restoreGitTemplate } from "../test/worktree-process.ts";
import { InspectionTimeoutError, pinnedGitEnvironment, type GitInspection } from "./git.ts";
import {
  mergeRepoWorktreeConfig,
  parseRepoWorktreeConfig,
  readRepoWorktreeConfig,
  repoConfigMissingWarning,
} from "./repo-config.ts";
import { StalledWitnessError } from "./witness-context.ts";

const path = ".swarmready/worktree.json";
const json = '{"version":1}';
const template = { commit: { message: "initial" } };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "repo-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  restoreGitTemplate(repo, template);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: { ...pinnedGitEnvironment(), AGENT_EVIDENCE_ROOT_WITHIN: root },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const read = (
    defaultBranch: string | null = "main",
    trustedRemotes?: Map<string, string>,
    runner: GitInspection = inspectGit,
  ) =>
    readRepoWorktreeConfig({
      repo,
      git: runner,
      defaultBranch: defaultBranch ?? undefined,
      trustedRemotes,
    });
  const commit = (stage = true) => {
    if (stage) git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=fixture@localhost", "commit", "-qm", "policy");
  };
  return { root, repo, git, read, commit };
}

void test("closed schema rejects invalid JSON and unexpected fields or values", () => {
  for (const text of [
    "{",
    "[]",
    "null",
    "{}",
    '{"version":"1"}',
    '{"version":2}',
    ...[
      "__proto__",
      "constructor",
      "prototype",
      "processVisibility",
      "containers",
      "ownership",
      "evidenceProof",
      "discardEvidence",
    ].map((key) => '{"version":1,"' + key + '":null}'),
    ...[
      '"classifyCommand":"run"',
      '"exportCommand":"run"',
      '"constructor":null',
      '"disposable":["*"]',
      '"disposable":["cache/*/x"]',
      '"evidence":["../logs"]',
      '"copiedConfig":["a\\u2028b"]',
      '"copiedConfig":[false]',
      '"unknownBytes":-1',
      '"unknownBytes":1.5',
      '"unknownBytes":9007199254740992',
    ].map((entry) => '{"version":1,"ignored":{' + entry + "}}"),
    '{"version":1,"branchPublication":"anything"}',
    '{"version":1,"ignored":null}',
  ])
    assert.throws(() => parseRepoWorktreeConfig(text), Error, text);
  assert.throws(
    () => parseRepoWorktreeConfig('{"version":1,"https://user:password@host\\u2028":null}'),
    (error: Error) =>
      error.message.includes("unknown key") && !/password|\u2028/u.test(error.message),
  );
});

void test("CLI fields override repo values and evidence is a protective union", () => {
  const repo = parseRepoWorktreeConfig(
    '{"version":1,"branchPublication":"remote-reachable","ignored":{"disposable":["cache/*"],"copiedConfig":[".env"],"evidence":["logs/*"],"unknownBytes":20}}',
  );
  const cli = {
    ignored: { disposable: ["temp/*"], evidence: ["logs/*", "proof/*"], unknownBytes: 0 },
  };
  const merged = mergeRepoWorktreeConfig(cli, repo);
  assert.deepEqual(merged.ignored, {
    disposable: ["temp/*"],
    copiedConfig: [".env"],
    evidence: ["logs/*", "proof/*"],
    unknownBytes: 0,
    classifyCommand: undefined,
    exportCommand: undefined,
  });
  assert.deepEqual(cli.ignored.evidence, ["logs/*", "proof/*"]);
  assert.equal(merged.branchPublication, "remote-reachable");
  assert.equal(mergeRepoWorktreeConfig({}).branchPublication, "exact-pr");
  assert.deepEqual(mergeRepoWorktreeConfig({}, repo).ignored, {
    ...repo.ignored,
    classifyCommand: undefined,
    exportCommand: undefined,
  });
  const legacy = { remoteReachability: "local-tracking" as const };
  const guarded = mergeRepoWorktreeConfig(legacy, repo);
  assert.equal(guarded.branchPublication, "exact-pr");
  assert.equal(guarded.warning?.code, "repo-config-branch-publication-skipped");
  assert.equal(mergeRepoWorktreeConfig({ ...legacy, detached: true }, repo).warning, undefined);
  assert.equal(
    mergeRepoWorktreeConfig({ ...legacy, branchPublication: "remote-reachable" }, repo)
      .branchPublication,
    "remote-reachable",
  );
  assert.equal(
    mergeRepoWorktreeConfig({ branchPublication: "exact-pr" }, repo).branchPublication,
    "exact-pr",
  );
});

void test("reads the commit and blob by OID, ignoring both working trees", async (t) => {
  const { root, repo, git, read, commit } = fixture(t);
  mkdirSync(join(repo, ".swarmready"));
  writeFileSync(join(repo, path), json);
  const absent = await read();
  assert.equal(absent.status, "absent");
  assert.match(repoConfigMissingWarning(absent).message, /refs\/heads\/main/u);
  commit();
  const candidate = join(root, "candidate");
  git("worktree", "add", "--detach", candidate);
  writeFileSync(join(candidate, path), "invalid candidate edit");
  writeFileSync(join(repo, path), "invalid primary edit");
  const commitOid = git("rev-parse", "HEAD");
  const blobOid = git("rev-parse", "HEAD:" + path);
  const expected = {
    status: "ok",
    ref: "refs/heads/main",
    branch: "main",
    remote: undefined,
    commitOid,
    shortSha: commitOid.slice(0, 12),
    blobOid,
    config: { version: 1, ignored: undefined, branchPublication: undefined },
  };
  assert.deepEqual(await read(), expected);
  const moving: GitInspection = async (cwd, args) => {
    if (args.includes("ls-tree")) git("update-ref", "refs/heads/main", commitOid + "^");
    return inspectGit(cwd, args);
  };
  assert.deepEqual(await read("main", undefined, moving), expected);
  assert.equal((await read()).status, "absent");
});

void test("an invalid remote name cannot hide origin or enable local fallback", async (t) => {
  const { git, read } = fixture(t);
  git("config", "remote.file://example.invalid/repo.url", "https://example.invalid/repo");
  assert.equal((await read()).status, "unresolved");
  git("remote", "add", "origin", "https://example.invalid/repo");
  const result = await read();
  assert.equal(result.status === "missing-ref" && result.ref, "refs/remotes/origin/main");
});

void test("selects configured remotes and exact ref names", async (t) => {
  const { git, read } = fixture(t);
  const sha = git("rev-parse", "HEAD");
  const branch = "release/v1+café's$";
  assert.equal((await read(null)).status, "unresolved");
  for (const name of ["@", "a:b", "../x", "-flag", "HEAD~1", "a\u0085b", "a\u2028b", "a\uD800b"])
    assert.equal((await read(name)).status, "unresolved", name);
  git("remote", "add", "Upstream", "https://example.invalid/repo");
  git("update-ref", "refs/remotes/Upstream/" + branch, sha);
  git("symbolic-ref", "refs/remotes/Upstream/HEAD", "refs/remotes/Upstream/" + branch);
  const upstream = await read(null);
  assert.equal(upstream.status === "absent" && upstream.ref, "refs/remotes/Upstream/" + branch);
  git("remote", "add", "fork", "https://example.invalid/fork");
  assert.equal((await read(branch)).status, "unresolved");
  const trusted = new Map([["Upstream", "https://example.invalid/repo"]]);
  assert.deepEqual(await read(branch, trusted), upstream);
  git("remote", "add", "origin", "https://example.invalid/origin");
  git("update-ref", "refs/remotes/origin/main/extra", sha);
  const missing = await read("main", trusted);
  assert.deepEqual(missing, {
    status: "missing-ref",
    ref: "refs/remotes/origin/main",
    branch: "main",
    remote: "origin",
  });
  if (missing.status === "missing-ref")
    assert.match(repoConfigMissingWarning(missing).message, /git fetch -- origin/u);
});

void test("rejects unsafe Git entries and checks blob size before reading", async (t) => {
  for (const [kind, cause] of [
    ["parent-link", /\.swarmready is a symbolic link/u],
    ["file-link", /worktree.json is a symbolic link/u],
    ["gitlink", /must be a regular file/u],
    ["tree", /must be a regular file/u],
    ["large", /65536/u],
    ["utf8", /invalid UTF-8/u],
    ["bom", /BOM/u],
  ] as const) {
    await t.test(kind, async (context) => {
      const { repo, git, read, commit } = fixture(context);
      const file = join(repo, path);
      if (kind === "parent-link") symlinkSync("elsewhere", join(repo, ".swarmready"));
      else {
        mkdirSync(join(repo, ".swarmready"));
        if (kind === "file-link") symlinkSync("elsewhere", file);
        else if (kind === "gitlink")
          git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD"), path);
        else if (kind === "tree") {
          mkdirSync(file);
          writeFileSync(join(file, "child"), json);
        } else {
          const data = {
            large: Buffer.alloc(65_537),
            utf8: Buffer.from([255]),
            bom: Buffer.from("\uFEFF" + json),
          }[kind];
          writeFileSync(file, data);
        }
      }
      commit(kind !== "gitlink");
      let readBlob = false;
      const result = await read("main", undefined, async (cwd, args) => {
        readBlob ||= args.includes("cat-file");
        return inspectGit(cwd, args);
      });
      assert.equal(result.status, "invalid");
      assert.match(result.detail, /^refs\/heads\/main \([a-f0-9]{12}\): /u);
      assert.match(result.detail, cause);
      if (kind === "large") assert.equal(readBlob, false);
    });
  }
});

void test("surfaces read failure without subprocess output and propagates pass interruption", async (t) => {
  const { repo, git, read, commit } = fixture(t);
  mkdirSync(join(repo, ".swarmready"));
  writeFileSync(join(repo, path), json);
  commit();
  for (const error of [
    new InspectionTimeoutError(),
    new StalledWitnessError("repo", undefined, "blocked"),
  ])
    await assert.rejects(
      read("main", undefined, () => {
        throw error;
      }),
      (caught) => caught === error,
    );
  const result = await read("main", undefined, async (cwd, args) => {
    if (args.includes("cat-file")) throw new Error("https://user:password@host");
    return inspectGit(cwd, args);
  });
  assert.equal(result.status, "invalid");
  assert.match(result.detail, /could not read the policy blob$/u);
  const oid = git("rev-parse", "HEAD:" + path);
  git("remote", "add", "origin", "./unavailable");
  git("config", "remote.origin.promisor", "true");
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
  const missing = await read("main", undefined, async (cwd, args) => {
    if (args.includes("cat-file"))
      rmSync(join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    return inspectGit(cwd, args);
  });
  assert.equal(missing.status, "invalid");
  assert.match(missing.detail, /could not read the policy blob$/u);
});
