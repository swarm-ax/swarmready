import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { createEvidenceStore } from "../evidence/create.ts";
import { childProcess, execFileSync, inspectGit, withTestGit } from "../test/worktree-process.ts";
import { gates } from "./gates.generated.ts";
import { gate as treeWalk } from "./gates/tree-walk.ts";
import { outside } from "./git.ts";
import { inventory } from "./inventory.ts";
import { dispatchRecordPath, utf8PathBytes } from "./journal.ts";
import { nestedMount, parseMounts } from "./mounts.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function fixture(t: TestContext, parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(parent, "inventory-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const topic = join(root, "harness", "child");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "--allow-empty",
    "-m",
    "Initial",
  );
  git("worktree", "add", "-b", "topic", topic);
  const cliArgs = [
    "--import",
    new URL("../test/idle-process.ts", import.meta.url).href,
    join(import.meta.dirname, "../cli.ts"),
    "worktree",
  ];
  const stateHome = join(root, "state");
  const cliEnv = { ...env, XDG_STATE_HOME: stateHome };
  const cli = (cwd: string, ...args: string[]) =>
    execFileSync(process.execPath, [...cliArgs, ...args], { cwd, env: cliEnv, encoding: "utf8" });
  const runInventory = (args: readonly string[], preload?: string) =>
    childProcess.spawnSync(
      process.execPath,
      [
        ...(preload === undefined ? [] : ["--import", preload]),
        ...cliArgs,
        "inventory",
        "--repo-dir",
        repo,
        ...args,
      ],
      { cwd: root, env: cliEnv, encoding: "utf8" },
    );
  const list = (cwd = repo, ...args: string[]) => {
    const output = cli(cwd, "inventory", "--repo-dir", repo, "--json", ...args);
    const { data, ok, command, schema } = JSON.parse(output) as {
      schema: number;
      ok: boolean;
      command: string;
      data: {
        id: string;
        path: string;
        branch: string | null;
        head: string;
        verdict: string;
        reason: string;
        next: string;
      }[];
    };
    assert.equal(schema, 1);
    assert.equal(ok, true);
    assert.equal(command, "swarmready worktree inventory");
    for (const row of data) {
      assert.equal(row.verdict, "keep");
      assert.ok(row.next);
    }
    return data;
  };
  const rows = (cwd = repo, ...args: string[]) => list(cwd, "--default-branch", "main", ...args);
  const reason = (cwd = repo, ...args: string[]) =>
    rows(cwd, ...args).find((row) => row.path === topic)?.reason;
  return { repo, root, topic, git, cli, list, rows, reason, runInventory, stateHome };
}

void test("inventory --detached selects linked detached checkouts without branch policy", (t) => {
  const { root, git, list, runInventory } = fixture(t);
  git("switch", "--detach");
  assert.deepEqual(list(root, "--detached"), []);

  const detached = join(root, "detached");
  git("worktree", "add", "--detach", detached);
  const rows = list(root, "--detached", "--ownership", "none");
  assert.deepEqual(
    rows.map(({ path, branch }) => [path, branch]),
    [[detached, null]],
  );
  const row = rows.at(0);
  assert.ok(row);
  assert.equal(row.reason, "recent-activity");
  assert.match(row.next, /--detached/u);
  assert.doesNotMatch(row.next, /--default-branch/u);
  assert.equal(list(root).find(({ path }) => path === detached)?.reason, "unverified-policy");

  for (const args of [
    ["--detached", "--detached"],
    ["--detached", "true"],
    ["--path", detached, "--detached"],
    ["--detached", "--path", detached],
  ]) {
    const result = runInventory([...args, "--json"]);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stdout + result.stderr, /WORKTREE_USAGE/u);
  }
});

void test("inventory --path selects the registered checkout by canonical path", (t) => {
  const { repo, root, topic, git, rows } = fixture(t);
  symlinkSync(topic, join(root, "alias"));
  const registrations = git("worktree", "list", "--porcelain");
  const all = rows(root);
  assert.deepEqual(
    all.map((row) => row.path),
    [repo, topic],
  );
  for (const path of [topic, "alias", topic + "/"]) {
    assert.deepEqual(rows(root, "--path", path), [all[1]]);
  }
  assert.deepEqual(rows(root, "--path", repo), [all[0]]);
  assert.equal(git("worktree", "list", "--porcelain"), registrations);
});

void test("inventory --path rejects unregistered paths and invalid values", (t) => {
  const { root, topic, runInventory } = fixture(t);
  mkdirSync(join(root, "unregistered"));
  mkdirSync(join(topic, "sub"));
  symlinkSync(join(root, "missing"), join(root, "dangling"));
  for (const [args, status, code] of [
    [["--path", "missing"], 1, "WORKTREE_ACTION_REQUIRED"],
    [["--path", "unregistered"], 1, "WORKTREE_ACTION_REQUIRED"],
    [["--path", join(topic, "sub")], 1, "WORKTREE_ACTION_REQUIRED"],
    [["--path", "dangling"], 1, "WORKTREE_ACTION_REQUIRED"],
    [["--path", topic, "--path", topic], 2, "WORKTREE_USAGE"],
    [["--path", ""], 2, "WORKTREE_USAGE"],
    [["--path", "--repo-dir"], 2, "WORKTREE_USAGE"],
    [["--path", "https://user:secret@localhost/checkout"], 2, "WORKTREE_USAGE"],
  ] as const) {
    const result = runInventory(["--json", ...args]);
    const output = JSON.parse(result.stdout) as {
      schema: number;
      ok: boolean;
      data: unknown;
      error: { code: string; message: string };
    };
    assert.equal(result.status, status);
    assert.equal(output.schema, 1);
    assert.equal(output.ok, false);
    assert.equal(output.data, null);
    assert.equal(output.error.code, code);
    if (status === 1) assert.match(output.error.message, /registration-missing.*--path/u);
  }
});

void test("inventory --path reports canonical helper failures as discovery errors", (t) => {
  const { topic, runInventory } = fixture(t);
  for (const worker of ["process.exit(42)", "setInterval(() => {}, 1000)"]) {
    const preload = `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = childProcess.spawn;
      childProcess.spawn = (file, args, options) => {
        const sourceIndex = args.indexOf("-e") + 1;
        if (sourceIndex > 0 && args[sourceIndex]?.includes("canonicalHex") &&
            args.at(-1) === ${JSON.stringify(utf8PathBytes(topic).toString("hex"))}) {
          args = args.slice();
          args[sourceIndex] = ${JSON.stringify(worker)};
        }
        return spawn(file, args, options);
      };
      syncBuiltinESMExports();
    `;
    const result = runInventory(
      ["--json", "--path", topic],
      "data:text/javascript," + encodeURIComponent(preload),
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout) as {
      error: { code: string; message: string };
    };
    assert.equal(output.error.code, "WORKTREE_DISCOVERY");
    assert.equal(output.error.message, "Could not match --path to a Git registration.");
  }
});

void test("inventory --path reports an invalid journal only for the selected checkout", (t) => {
  const { repo, root, topic, rows, runInventory, stateHome } = fixture(t, "/var/tmp");
  const file = dispatchRecordPath(
    join(stateHome, "swarmready", "journal"),
    utf8PathBytes(join(repo, ".git")),
    utf8PathBytes(topic),
  );
  const healthy = rows(root, "--path", repo);
  mkdirSync(dirname(dirname(file)), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(file), { mode: 0o700 });
  writeFileSync(file, "{", { mode: 0o600 });

  const result = runInventory(["--json", "--path", topic]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout) as {
    data: { path: string; reason: string }[];
  };
  assert.deepEqual(
    output.data.filter((row) => row.reason === "recovery-required").map((row) => row.path),
    [file],
  );
  assert.deepEqual(rows(root, "--path", repo), healthy);
});

void test("inventory --path reports matches and missing registrations in human output", (t) => {
  const { topic, runInventory } = fixture(t);
  const matched = runInventory(["--path", topic]);
  assert.equal(matched.status, 0, matched.stderr);
  assert.match(matched.stdout, /^keep [^\n]+\n$/u);
  assert.equal(matched.stderr, "");

  const missing = runInventory(["--path", "missing"]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /^WORKTREE_ACTION_REQUIRED registration-missing: .*--path/u);
});

void test("help worktree documents --path for inventory and retire", () => {
  const output = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "../cli.ts"), "help", "worktree", "--json"],
    { env, encoding: "utf8" },
  );
  const { data } = JSON.parse(output) as { data: { description: string; flags: string[] } };
  assert.ok(data.flags.includes("--path DIR"));
  assert.ok(data.flags.includes("--evidence-proof off|file|set"));
  assert.ok(data.flags.includes("--evidence-root DIR"));
  assert.ok(data.flags.includes("--evidence-repo KEY"));
  assert.match(data.description, /--path DIR with inventory or retire/u);
});

void test("WL-unregistered-directory", (t) => {
  const { root, repo, topic, rows } = fixture(t);
  const orphan = join(root, "harness", "orphan");
  mkdirSync(orphan);
  assert.deepEqual(
    rows().map((r) => r.path),
    [repo, topic],
  );
  assert.ok(existsSync(orphan));
});

void test("WL-protected-checkout", (t) => {
  const { repo, topic, git, list, rows, reason } = fixture(t);
  assert.equal(rows()[0]?.reason, "primary-checkout");
  assert.equal(list()[1]?.reason, "unverified-policy");
  assert.equal(reason(), "recent-activity");
  assert.equal(reason(repo, "--protected-ref", "refs/heads/bad..ref"), "unverified-policy");
  assert.equal(list(repo, "--default-branch", "bad name")[1]?.reason, "unverified-policy");
  assert.equal(reason(topic), "invoking-checkout");
  mkdirSync(join(topic, "sub"));
  assert.equal(reason(join(topic, "sub")), "invoking-checkout");
  assert.equal(reason(repo, "--protected-ref", "refs/heads/topic"), "protected-branch");
  assert.equal(reason(repo, "--protected-pattern", "refs/heads/top*"), "protected-branch");
  assert.equal(reason(repo, "--protected-pattern", "release/*"), "unverified-policy");
  assert.equal(reason(repo, "--protected-ref", "release/next"), "unverified-policy");
  assert.equal(reason(repo, "--protected-pattern", "refs/heads/bad..*"), "unverified-policy");
  git("-C", topic, "switch", "-c", "release/1/2");
  assert.equal(reason(repo, "--protected-pattern", "refs/heads/release/*"), "protected-branch");
  git("switch", "--detach");
  git("-C", topic, "switch", "main");
  assert.equal(reason(), "default-branch");
  assert.equal(list(repo, "--default-branch", "mian")[1]?.reason, "unverified-policy");
});

void test("WL-worktree-lock", (t) => {
  const { repo, topic, git, rows } = fixture(t);

  const snapshot = () =>
    [repo, topic].flatMap((dir) =>
      [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((p) => join(dir, p))]
        .sort()
        .map((path) => {
          const { mtimeNs, ctimeNs, ino } = lstatSync(path, { bigint: true });
          return [path, mtimeNs, ctimeNs, ino];
        }),
    );
  const unlocked = snapshot();
  assert.equal(rows()[1]?.reason, "recent-activity");
  assert.deepEqual(snapshot(), unlocked);
  git("worktree", "lock", topic);
  const plain = snapshot();
  assert.equal(rows()[1]?.reason, "worktree-lock");
  assert.deepEqual(snapshot(), plain);
  git("worktree", "unlock", topic);
  git("worktree", "lock", "--reason", "still busy", topic);
  const before = snapshot();
  const locked = rows()[1];
  assert.equal(locked?.reason, "worktree-lock");
  assert.match(locked.next, /worktree list --porcelain/u);
  assert.deepEqual(snapshot(), before);
  assert.match(git("worktree", "list", "--porcelain"), /locked still busy/u);
});

void test("WL-prunable-registration", (t) => {
  const { root, topic, git, reason } = fixture(t);
  const moved = join(root, "moved");
  renameSync(topic, moved);
  assert.equal(reason(), "prunable-registration");
  assert.ok(existsSync(moved));
  rmSync(moved, { recursive: true });
  assert.equal(reason(), "prunable-registration");
  assert.ok(git("worktree", "list", "--porcelain").includes(topic));
});

void test("WL-registered-path-symlink", async (t) => {
  const { repo, root, topic, reason } = fixture(t);
  const target = join(root, "target");
  renameSync(topic, target);
  symlinkSync(target, topic);
  mkdirSync(join(target, "sub"));
  assert.equal(reason(join(target, "sub")), "invoking-checkout");
  assert.equal(reason(repo), "recent-activity");
  // Both spellings reach one physical checkout and one admin directory.
  const { classifyAll, lookupIdentities } = await import("./identity-batch.ts");
  const common = join(repo, ".git");
  const { rows: spellings } = await classifyAll([topic, target], common, (data) =>
    withTestGit((git) => lookupIdentities(data, git ?? null)),
  );
  assert.equal(spellings.length, 2);
  for (const row of spellings) assert.deepEqual(row, spellings[0]);
  assert.equal(spellings[0]?.target, target);
  rmSync(topic);
  symlinkSync(repo, topic);
  assert.equal(reason(root), "unreadable-git-identity");
  assert.ok(existsSync(target));
});

void test("WL-unreadable-git-identity", async (t) => {
  const { repo, topic, root, git, reason } = fixture(t);
  git("-C", topic, "switch", "--detach");
  const pointer = join(topic, ".git");
  const saved = join(root, "saved");
  chmodSync(pointer, 0);
  assert.equal(reason(), "unreadable-git-identity");
  chmodSync(pointer, 0o644);
  renameSync(pointer, saved);
  symlinkSync(saved, pointer);
  assert.equal(reason(), "unreadable-git-identity");
  rmSync(pointer);
  mkdirSync(pointer);
  assert.equal(reason(), "unreadable-git-identity");
  rmSync(pointer, { recursive: true });
  const other = join(root, "other");
  git("worktree", "add", "--detach", other);
  writeFileSync(pointer, readFileSync(join(other, ".git")));
  assert.equal(reason(), "unreadable-git-identity");
  renameSync(saved, pointer);
  const { inventory } = await import("./inventory.ts");
  const topicConfigWorktree = join(
    git("-C", topic, "rev-parse", "--absolute-git-dir"),
    "config.worktree",
  );
  writeFileSync(topicConfigWorktree, "\n");
  try {
    for (const fault of ["timeout", "head"]) {
      const results = await Promise.resolve(
        inventory(
          { repo, cwd: repo, processes: () => [], defaultBranch: "main", refs: [], patterns: [] },
          async (cwd, args) => {
            if (cwd === topic && fault === "timeout") throw new Error("ETIMEDOUT");
            const bytes = await inspectGit(cwd, args);
            return cwd === topic
              ? Buffer.from(bytes.toString().replace(git("rev-parse", "HEAD"), "0".repeat(40)))
              : bytes;
          },
        ),
      );
      assert.equal(results.find((row) => row.path === topic)?.reason, "unreadable-git-identity");
      assert.equal(results.find((row) => row.path === other)?.reason, "recent-activity");
    }
  } finally {
    rmSync(topicConfigWorktree, { force: true });
  }
  assert.ok(existsSync(pointer) && existsSync(other));
  assert.equal(git("worktree", "list").split("\n").length, 3);
});

void test("WL-non-utf8-registration", (t) => {
  const { repo, root, git, rows } = fixture(t);
  const before = rows();
  const bad = join(root, "zbad");
  git("worktree", "add", "-b", "bad", bad);
  const admin = git("-C", bad, "rev-parse", "--absolute-git-dir");
  const binary = Buffer.from([255]);
  const badPath = Buffer.concat([Buffer.from(bad), binary]);
  // Some filesystems reject invalid UTF-8 filenames. Git still lists the raw registration.
  if (process.platform === "linux") renameSync(bad, badPath);
  writeFileSync(join(admin, "gitdir"), Buffer.concat([badPath, Buffer.from("/.git\n")]));
  const paths = rows(repo);
  // The present checkout's admin cannot be identified from its bytes, so every
  // registration keeps its earlier reason or fails the identity gate.
  assert.deepEqual(paths[0], before[0]);
  assert.equal(paths[1]?.reason, "unreadable-git-identity");
  assert.match(paths[1].next, / worktree list --porcelain -z \| od -An -tx1$/u);
  assert.equal(paths[2]?.reason, "non-utf8-registration");
  assert.equal(paths[2].path, "bytes:" + badPath.toString("hex"));
  if (process.platform === "linux") {
    assert.ok(existsSync(badPath));
    renameSync(badPath, bad);
  }
  writeFileSync(join(admin, "gitdir"), bad + "/.git\n");
  writeFileSync(
    join(admin, "HEAD"),
    Buffer.concat([Buffer.from("ref: refs/heads/bad"), binary, Buffer.from("\n")]),
  );
  const branches = rows();
  assert.deepEqual(branches.slice(0, 2), before);
  assert.equal(branches[2]?.reason, "non-utf8-registration");
  assert.equal(branches[2].branch, "bytes:626164ff");
  assert.ok(!JSON.stringify([paths, branches]).includes("\uFFFD"));
});

void test("inventory text, duplicate IDs and contract", (t) => {
  const { repo, root, git, cli, rows } = fixture(t);
  git("worktree", "add", "--detach", join(root, "else\nwhere", "child"));
  const entries = rows(repo, "--mode", "auto", "--min-idle-hours", "0.5");
  assert.equal(entries.length, 3);
  assert.equal(new Set(entries.map((row) => row.id)).size, 3);
  for (const entry of entries.slice(1)) assert.match(entry.id, /^child~[0-9a-f]{12}$/u);
  assert.equal(entries[1]?.branch, null);
  assert.equal(entries[1].head, git("rev-parse", "HEAD"));
  const lines = cli(repo, "inventory", "--mode", "advise").trimEnd().split("\n");
  assert.equal(lines.length, 3);
  for (const line of lines) assert.match(line, /^keep /u);
  const contract = (
    JSON.parse(cli(root, "contract", "--json")) as {
      data: { version: number; capabilities: string[]; reasons: string[]; invalidUtf8: string };
    }
  ).data;
  assert.equal(contract.version, 1);
  assert.deepEqual(contract.capabilities, ["inventory", "retire"]);
  assert.equal(contract.invalidUtf8, "bytes:<hex>");
  for (const row of entries) assert.ok(contract.reasons.includes(row.reason));
});

void test("WL-unreadable-git-identity rejects both registrations sharing a detached checkout", (t) => {
  const { root, repo, topic, git, rows } = fixture(t);
  git("-C", topic, "switch", "--detach");
  const other = join(root, "other");
  git("worktree", "add", "--detach", other);
  renameSync(topic, join(root, "saved"));
  symlinkSync(other, topic);
  const entries = rows();
  assert.equal(entries.length, 3);
  for (const entry of entries.filter((row) => row.path !== repo)) {
    assert.equal(entry.reason, "unreadable-git-identity");
    assert.match(entry.next, /rev-parse --absolute-git-dir/u);
  }
  assert.ok(existsSync(join(other, ".git")));
});

void test("WL-unreadable-git-identity checks pointer type and admin location before Git", async (t) => {
  const { repo, topic, root, git } = fixture(t);
  const { verified } = await import("./identity.ts");
  const { registrations } = await import("./registrations.ts");
  const entry = registrations(Buffer.from(git("worktree", "list", "--porcelain", "-z")))[1];
  assert.ok(entry);
  const pointer = join(topic, ".git");
  const common = join(repo, ".git");
  const saved = join(root, "saved");
  const unexpected = (): never => assert.fail("invalid pointers must fail before running Git");
  const admin = join(common, "worktrees", "child");
  const { dev, ino } = statSync(admin, { bigint: true });
  const found = {
    kind: "candidate",
    target: topic,
    admin,
    dev: String(dev),
    ino: String(ino),
  } as const;
  renameSync(pointer, saved);
  symlinkSync(saved, pointer);
  assert.equal(await verified(entry, found, common, unexpected), false);
  rmSync(pointer);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "gitdir"), pointer + "\n");
  writeFileSync(pointer, "gitdir: " + outside + "\n");
  assert.equal(await verified(entry, found, common, unexpected), false);
  // Even when the candidate names it, an admin outside common/worktrees fails.
  const { dev: outsideDev, ino: outsideIno } = statSync(outside, { bigint: true });
  const elsewhere = {
    target: topic,
    admin: outside,
    dev: String(outsideDev),
    ino: String(outsideIno),
  };
  assert.equal(await verified(entry, elsewhere, common, unexpected), false);
});

void test("WL-unreadable-git-identity verifies the admin the classifier found", async (t) => {
  const { repo, topic, root, git } = fixture(t);
  const { verified } = await import("./identity.ts");
  const { registrations } = await import("./registrations.ts");
  const entry = registrations(Buffer.from(git("worktree", "list", "--porcelain", "-z")))[1];
  assert.ok(entry);
  const common = join(repo, ".git");
  const admin = join(common, "worktrees", "child");
  const { dev, ino } = statSync(admin, { bigint: true });
  const found = { target: topic, admin, dev: String(dev), ino: String(ino) };
  assert.equal(await verified(entry, found, common, inspectGit), admin);
  // Another path to the same directory, as through a mount alias.
  assert.equal(
    await verified(entry, { ...found, admin: admin + "-alias" }, common, inspectGit),
    false,
  );
  // A back-pointer must keep the registered spelling, or resolve to this checkout.
  const back = join(admin, "gitdir");
  const saved = readFileSync(back);
  const alias = join(root, "alias");
  symlinkSync(topic, alias);
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other", ".git"), "gitdir: " + admin + "\n");
  for (const record of [join(alias, ".git"), "../../../../other/.git"]) {
    writeFileSync(back, record + "\n");
    assert.equal(await verified(entry, found, common, inspectGit), false, record);
  }
  writeFileSync(back, saved);
  assert.equal(await verified(entry, found, common, inspectGit), admin);
  // A directory replaced at the same path after classification.
  renameSync(admin, admin + ".old");
  cpSync(admin + ".old", admin, { recursive: true });
  assert.equal(await verified(entry, found, common, inspectGit), false);
});

void test("WL-unreadable-git-identity reads a complete listing and reserves every name", async () => {
  const { registrations } = await import("./registrations.ts");
  const { createHash } = await import("node:crypto");
  const head = "HEAD " + "a".repeat(40);
  const listing = (...records: string[]) =>
    Buffer.from(records.map((record) => record + "\0\0").join(""), "latin1");
  const hash = createHash("sha256").update("/x/child").digest("hex").slice(0, 12);
  // z's basename is the ID x would take, so x takes an ordinal instead.
  const ids = registrations(
    listing(
      "worktree /x/child\0" + head + "\0detached",
      "worktree /y/child\0" + head + "\0detached",
      "worktree /z/child~" + hash + "\0" + head + "\0detached",
    ),
  ).map((entry) => entry.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[2], "child~" + hash);
  assert.match(ids[0] ?? "", new RegExp("^child~" + hash + "~[0-9]+$", "u"));
  for (const bad of [
    Buffer.from("worktree /a\0" + head + "\0detached\0", "latin1"),
    listing("worktree /a\0HEAD xyz\0detached"),
    listing("worktree /a\0detached"),
    listing("worktree a\0" + head),
  ])
    assert.throws(() => registrations(bad), /Git worktree/u);
  assert.equal(registrations(listing("worktree /r.git\0bare"))[0]?.path, "/r.git");
});

void test("WL-unreadable-git-identity validates every record of the listing", async () => {
  const { registrations } = await import("./registrations.ts");
  const head = "HEAD " + "a".repeat(40);
  const listing = (...records: string[]) =>
    Buffer.from(records.map((record) => record + "\0\0").join(""), "latin1");
  const primary = "worktree /r\0" + head + "\0branch refs/heads/main";
  // Shapes Git writes parse in full.
  const parsed = registrations(
    listing(
      primary,
      "worktree /a\0" + head + "\0detached\0locked\0prunable gitdir file points nowhere",
      "worktree /b\0" + head + "\0branch refs/heads/b\0locked reason\nwith a newline",
      "worktree /c\0HEAD " + "0".repeat(40),
    ),
  );
  assert.deepEqual(
    parsed.map((entry) => [entry.path, entry.locked, entry.prunable]),
    [
      ["/r", false, false],
      ["/a", true, true],
      ["/b", true, false],
      ["/c", false, false],
    ],
  );
  const linked = "worktree /a\0" + head;
  for (const [label, bad] of [
    ["a second worktree line", listing(primary, linked + "\0detached\0worktree /b\0" + head)],
    ["a second HEAD", listing(primary, linked + "\0" + head)],
    ["detached and branch", listing(primary, linked + "\0detached\0branch refs/heads/a")],
    ["branch before HEAD", listing(primary, "worktree /a\0branch refs/heads/a\0" + head)],
    ["prunable before locked", listing(primary, linked + "\0prunable gone\0locked")],
    ["a bare linked checkout", listing(primary, "worktree /a\0bare")],
    ["a bare checkout with a ref line", listing("worktree /r\0bare\0detached")],
    ["a locked primary checkout", listing(primary + "\0locked")],
    ["a prunable primary checkout", listing(primary + "\0prunable gone")],
    ["an empty branch", listing(primary, linked + "\0branch ")],
    ["prunable without a reason", listing(primary, linked + "\0prunable")],
    ["an unknown line", listing(primary, linked + "\0detached\0shallow")],
    ["a HEAD with a trailing byte", listing(primary, linked + "0")],
    ["a word that starts with detached", listing(primary, linked + "\0detachedx")],
    ["a word that starts with locked", listing(primary, linked + "\0lockedx")],
    ["an empty listing", Buffer.from("\0\0")],
    ["an empty record", Buffer.from(primary + "\0\0\0\0", "latin1")],
  ] as const)
    assert.throws(() => registrations(bad), /Git worktree/u, label);
});

void test("WL-unreadable-git-identity fails discovery when the listing loses one NUL", async (t) => {
  const { repo, root, git } = fixture(t);
  const { inventory } = await import("./inventory.ts");
  const { registrations } = await import("./registrations.ts");
  const { lookupIdentities } = await import("./identity-batch.ts");
  const other = join(root, "other");
  git("worktree", "add", "--detach", other);
  git("worktree", "lock", "--reason", "kept\nfor review", other);
  const bytes = await inspectGit(repo, ["worktree", "list", "--porcelain", "-z"]);
  const paths = registrations(bytes).map((entry) => entry.raw);
  assert.equal(paths.length, 3);
  // No single lost NUL drops or merges a registration.
  for (let index = bytes.indexOf(0); index !== -1; index = bytes.indexOf(0, index + 1)) {
    const damaged = Buffer.concat([bytes.subarray(0, index), bytes.subarray(index + 1)]);
    let kept: string[];
    try {
      kept = registrations(damaged).map((entry) => entry.raw);
    } catch {
      continue;
    }
    assert.deepEqual(kept, paths, "NUL at " + String(index));
  }
  let lookups = 0;
  const options = {
    repo,
    cwd: repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    identityLookup: (data: string[]) => {
      lookups++;
      return withTestGit((git) => lookupIdentities(data, git ?? null));
    },
  };
  await inventory(options);
  assert.equal(lookups, 1);
  // The lost NUL before other's record would hide other inside the topic record.
  const lost = async (cwd: string, args: string[]) => {
    const result = await inspectGit(cwd, args);
    if (args[0] !== "worktree") return result;
    const listing = result.toString("latin1");
    const record = "\0\0worktree " + other + "\0";
    assert.ok(listing.includes(record));
    return Buffer.from(listing.replace(record, record.slice(1)), "latin1");
  };
  await assert.rejects(inventory(options, lost), { code: "WORKTREE_DISCOVERY" });
  assert.equal(lookups, 1);
});

void test("WL-unreadable-git-identity bounds Git discovery in each checkout", async (t) => {
  const { repo, root, topic, git } = fixture(t);
  const { inventory } = await import("./inventory.ts");
  const { checkoutCeiling } = await import("./git.ts");
  // An idle detached checkout reaches every gate, the ones that run Git at its registered path too.
  git("-C", topic, "switch", "--detach");
  const options = {
    ownership: "none",
    processes: () => [],
    repo,
    cwd: repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    now: () => Date.now() + 48 * 3600000,
    minIdleHours: 24,
  };
  const calls = async (checkout: string) => {
    const ceilings: (string | undefined)[] = [];
    const rows = await inventory(options, (cwd: string, args: string[], ceiling?: string) => {
      if (cwd === checkout) ceilings.push(ceiling);
      return inspectGit(cwd, args, ceiling);
    });
    assert.equal(rows.find((row) => row.path === checkout)?.reason, "unpublished-commit");
    return ceilings;
  };
  // Every Git call in the checkout, from the identity check on, stops at its parent.
  const direct = await calls(topic);
  assert.ok(direct.length > 0);
  for (const ceiling of direct) assert.equal(ceiling, dirname(topic));
  // A checkout registered through a link stops at its physical parent at either spelling.
  // Populate refs/worktree/ so Gate 210 runs git at the registered path instead of skipping via lstat.
  git("-C", topic, "update-ref", "refs/worktree/bound", "HEAD");
  const admin = join(repo, ".git", "worktrees", "child");
  const alias = join(root, "alias");
  symlinkSync(join(root, "harness"), alias);
  writeFileSync(join(admin, "gitdir"), join(alias, "child", ".git") + "\n");
  const aliasedPhysical: (string | undefined)[] = [];
  const spelled: (string | undefined)[] = [];
  const aliasedRows = await inventory(options, (cwd: string, args: string[], ceiling?: string) => {
    if (cwd === join(alias, "child")) spelled.push(ceiling);
    if (cwd === topic) aliasedPhysical.push(ceiling);
    return inspectGit(cwd, args, ceiling);
  });
  assert.equal(
    aliasedRows.find((row) => row.path === join(alias, "child"))?.reason,
    "unpublished-commit",
  );
  assert.ok(spelled.length > 0);
  assert.ok(aliasedPhysical.length > 0);
  for (const ceiling of [...spelled, ...aliasedPhysical]) assert.equal(ceiling, dirname(topic));
  // Without the ceiling Git climbs from a checkout without .git to a pointer above it.
  rmSync(join(topic, ".git"));
  writeFileSync(join(root, "harness", ".git"), "gitdir: " + admin + "\n");
  const query = ["rev-parse", "--absolute-git-dir"];
  assert.equal((await inspectGit(topic, query)).toString().trim(), admin);
  await assert.rejects(() => inspectGit(topic, query, checkoutCeiling(topic)));
  assert.equal(checkoutCeiling("/a/b"), "/a");
  for (const path of ["/", "relative/b", "/a:b/c"]) assert.throws(() => checkoutCeiling(path));
});

void test("worktree next commands identify the inspection or policy retry", (t) => {
  const { repo, topic, list, rows } = fixture(t);
  assert.match(list()[1]?.next ?? "", /--default-branch/u);
  assert.match(
    rows(repo, "--protected-pattern", "release/*")[1]?.next ?? "",
    /PROTECTED_PATTERN_1/u,
  );
  assert.match(rows(topic)[1]?.next ?? "", /cd .*&& swarmready worktree inventory/u);
  assert.match(
    rows(repo, "--protected-ref", "refs/heads/topic")[1]?.next ?? "",
    /show-ref --verify refs\/heads\/topic/u,
  );
  assert.match(rows()[0]?.next ?? "", /rev-parse --git-common-dir/u);
  assert.match(rows()[1]?.next ?? "", /worktree inventory/u);
});

void test("inventory fails closed when a gate was added after generation", (t) => {
  const { root, repo } = fixture(t);
  const src = join(root, "src");
  cpSync(join(import.meta.dirname, ".."), src, { recursive: true });
  writeFileSync(join(src, "worktree/gates/extra.ts"), "export const gate = {};");
  assert.throws(
    () =>
      execFileSync(process.execPath, [join(src, "cli.ts"), "worktree", "inventory", "--json"], {
        cwd: repo,
        env,
      }),
    (error: unknown) => {
      assert.match(String((error as { stdout: Buffer }).stdout), /WORKTREE_GATE_INDEX/u);
      return true;
    },
  );
});

void test("WL-nested-repository tree walk sees the physical path of an aliased registration", async (t) => {
  const { root, repo, git } = fixture(t);
  const outer = join(root, "outer");
  const alias = join(root, "alias");
  const nested = join(outer, "child");
  git("worktree", "add", "--detach", outer);
  git("worktree", "add", "--detach", alias);
  renameSync(alias, nested);
  symlinkSync(nested, alias);
  const admin = git("-C", outer, "rev-parse", "--absolute-git-dir");

  // Exercise inventory's registered paths with the tree walk before other gates
  // can classify the moved checkout or the fresh parent.
  const previous = gates.splice(0, gates.length, {
    ...treeWalk,
    check(context, pass) {
      if (context.entry.path !== outer) return undefined;
      return treeWalk.check({ ...context, admin }, pass);
    },
  });
  try {
    const rows = await inventory({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
    });
    assert.equal(rows.find(({ path }) => path === outer)?.reason, "nested-repository");
  } finally {
    gates.splice(0, gates.length, ...previous);
  }
});

void test("WL-stalled-fuse realpath rejects non-UTF8 link targets", async (t) => {
  const { root } = fixture(t);
  const raw = Buffer.concat([Buffer.from(root + "/"), Buffer.from([255])]);
  mkdirSync(raw);
  const link = join(root, "link");
  symlinkSync(raw, link);
  await assert.rejects(outside("real", link));
});

void test(
  "WL-stalled-fuse nested mount errors keep and sibling prefixes pass",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { repo, topic } = fixture(t);
    const rows = await inventory({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      processes: () => ({
        paths: [],
        complete: false,
        match() {
          throw new Error("mountinfo");
        },
      }),
    });
    assert.equal(rows.find((row) => row.path === topic)?.reason, "unknown-checkout-process");
    const check = (point: string) =>
      nestedMount(
        parseMounts("1 0 8:1 / " + point + " rw - ext4 /dev/sda rw\n"),
        "/repo",
        "/admin",
      );
    assert.equal(check("/repo2"), undefined);
    assert.equal(check("/admin-copy"), undefined);
    assert.equal(check("/repo/sub"), "/repo/sub");
    assert.equal(check("/admin"), "/admin");
  },
);

void test("WL-evidence-export-proof inventory CLI validates proof flags and verifies complete sets via supervised helper", async (t) => {
  const { root, repo, topic, git } = fixture(t);
  git("-C", topic, "switch", "--detach");
  writeFileSync(join(topic, ".gitignore"), "evidence/\n");
  git("-C", topic, "add", ".gitignore");
  git(
    "-C",
    topic,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "Ignore evidence",
  );
  mkdirSync(join(topic, "evidence"), { recursive: true });
  writeFileSync(join(topic, "evidence", "a.txt"), "alpha\n");
  writeFileSync(join(topic, "evidence", "b.txt"), "beta\n");

  const storeRoot = join(root, "evidence-store");
  const missingRoot = join(root, "never-created-store");
  const cliEnv = {
    ...env,
    XDG_STATE_HOME: join(root, "state"),
    AGENT_EVIDENCE_ROOT_WITHIN: root,
  };
  const runInv = (extra: readonly string[]) =>
    childProcess.spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../test/idle-process.ts", import.meta.url).href,
        join(import.meta.dirname, "../cli.ts"),
        "worktree",
        "inventory",
        "--repo-dir",
        repo,
        "--path",
        topic,
        "--default-branch",
        "main",
        "--min-idle-hours",
        "0",
        "--ignored-evidence",
        "evidence/*",
        "--json",
        ...extra,
      ],
      { cwd: root, env: cliEnv, encoding: "utf8" },
    );

  // Invalid CLI combinations exit 2 with WORKTREE_USAGE.
  for (const bad of [
    ["--evidence-proof", "set"],
    ["--evidence-proof", "file"],
    ["--evidence-proof", "set", "--evidence-root", storeRoot],
    ["--evidence-proof", "set", "--evidence-repo", "owner/repo"],
    ["--evidence-proof", "off", "--evidence-root", storeRoot],
    ["--evidence-proof", "off", "--evidence-repo", "owner/repo"],
    ["--evidence-root", storeRoot],
    ["--evidence-repo", "owner/repo"],
    ["--evidence-proof", "bogus"],
    [
      "--evidence-proof",
      "set",
      "--evidence-proof",
      "set",
      "--evidence-root",
      storeRoot,
      "--evidence-repo",
      "owner/repo",
    ],
    [
      "--evidence-proof",
      "set",
      "--evidence-root",
      storeRoot,
      "--evidence-root",
      storeRoot,
      "--evidence-repo",
      "owner/repo",
    ],
    [
      "--evidence-proof",
      "set",
      "--evidence-root",
      storeRoot,
      "--evidence-repo",
      "owner/repo",
      "--evidence-repo",
      "owner/repo",
    ],
    ["--evidence-proof", "set", "--evidence-root", "-flag", "--evidence-repo", "owner/repo"],
    ["--evidence-proof", "set", "--evidence-root", storeRoot, "--evidence-repo", "../evil"],
    [
      "--evidence-proof",
      "set",
      "--evidence-root",
      "https://u:p@host/dir",
      "--evidence-repo",
      "owner/repo",
    ],
    [
      "--evidence-proof",
      "set",
      "--evidence-root",
      storeRoot + "\nbad",
      "--evidence-repo",
      "owner/repo",
    ],
  ]) {
    const res = runInv(bad);
    assert.equal(res.status, 2, JSON.stringify(bad) + ": " + res.stdout + res.stderr);
    assert.match(res.stdout, /WORKTREE_USAGE/u);
  }

  // Nonexistent store stays read-only (never created) and keeps with evidence-export-proof.
  const noStore = runInv([
    "--evidence-proof",
    "set",
    "--evidence-root",
    missingRoot,
    "--evidence-repo",
    "github.com/example/demo",
  ]);
  assert.equal(noStore.status, 0, noStore.stdout + noStore.stderr);
  const noStoreRow = (JSON.parse(noStore.stdout) as { data: { reason: string }[] }).data[0];
  assert.equal(noStoreRow?.reason, "evidence-export-proof");
  assert.equal(existsSync(missingRoot), false, "inventory must not create missing evidence roots");

  // Publish a complete pinned run for {a.txt, b.txt}.
  const previousWithin = process.env.AGENT_EVIDENCE_ROOT_WITHIN;
  process.env.AGENT_EVIDENCE_ROOT_WITHIN = root;
  t.after(() => {
    if (previousWithin === undefined) delete process.env.AGENT_EVIDENCE_ROOT_WITHIN;
    else process.env.AGENT_EVIDENCE_ROOT_WITHIN = previousWithin;
  });
  const repoStore = createEvidenceStore({
    root: storeRoot,
    quotas: { diskHeadroomBytes: 0 },
  }).openRepo({ worktree: topic });
  const proofFlags = [
    "--evidence-proof",
    "set",
    "--evidence-root",
    storeRoot,
    "--evidence-repo",
    repoStore.repo,
  ];

  // Unpinned run keeps.
  const unpinned = await repoStore.putFiles({ producer: "test-inv" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  const unpinnedRes = runInv(proofFlags);
  assert.equal(unpinnedRes.status, 0, unpinnedRes.stdout + unpinnedRes.stderr);
  assert.equal(
    (JSON.parse(unpinnedRes.stdout) as { data: { reason: string }[] }).data[0]?.reason,
    "evidence-export-proof",
  );

  // Pinning makes the complete set pass the ignored gate (advances to unknown-orchestration-owner).
  await repoStore.pin({
    runIds: [unpinned.runId],
    ref: "pr-1",
    reason: "keep durable proof",
    days: null,
  });
  const okRes = runInv(proofFlags);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  assert.equal(
    (JSON.parse(okRes.stdout) as { data: { reason: string }[] }).data[0]?.reason,
    "unknown-orchestration-owner",
  );

  // Retry command preserves evidence proof flags when policy is unverified.
  const retryRes = childProcess.spawnSync(
    process.execPath,
    [
      "--import",
      new URL("../test/idle-process.ts", import.meta.url).href,
      join(import.meta.dirname, "../cli.ts"),
      "worktree",
      "inventory",
      "--repo-dir",
      repo,
      "--path",
      topic,
      ...proofFlags,
      "--json",
    ],
    { cwd: root, env: cliEnv, encoding: "utf8" },
  );
  assert.equal(retryRes.status, 0, retryRes.stdout + retryRes.stderr);
  const retryRow = (JSON.parse(retryRes.stdout) as { data: { reason: string; next: string }[] })
    .data[0];
  assert.ok(retryRow !== undefined);
  assert.equal(retryRow.reason, "unverified-policy");
  assert.match(retryRow.next, /--evidence-proof set --evidence-root .* --evidence-repo/u);

  // Extra unexported checkout file fails set verification.
  writeFileSync(join(topic, "evidence", "extra.txt"), "extra\n");
  const extraRes = runInv(proofFlags);
  assert.equal(
    (JSON.parse(extraRes.stdout) as { data: { reason: string }[] }).data[0]?.reason,
    "evidence-export-proof",
  );
  rmSync(join(topic, "evidence", "extra.txt"));

  // Stray file inside runs/<runId>/files/ fails full-run verification.
  const stray = join(unpinned.directory, "files", "stray.txt");
  writeFileSync(stray, "stray\n", { mode: 0o400 });
  const strayRes = runInv(proofFlags);
  assert.equal(
    (JSON.parse(strayRes.stdout) as { data: { reason: string }[] }).data[0]?.reason,
    "evidence-export-proof",
  );
  rmSync(stray);

  // Legacy file mode also works through the supervised helper.
  const fileModeRes = runInv([
    "--evidence-proof",
    "file",
    "--evidence-root",
    storeRoot,
    "--evidence-repo",
    repoStore.repo,
  ]);
  assert.equal(fileModeRes.status, 0, fileModeRes.stdout + fileModeRes.stderr);
  assert.equal(
    (JSON.parse(fileModeRes.stdout) as { data: { reason: string }[] }).data[0]?.reason,
    "unknown-orchestration-owner",
  );
});
