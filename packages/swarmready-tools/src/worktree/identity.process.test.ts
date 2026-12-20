import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test, type TestContext } from "node:test";

import { execChild, execFileSync, fixtureConcurrency } from "../test/worktree-process.ts";

// These fixtures drive only the CLI, so they also run against older trees.
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
interface Row {
  id: string;
  path: string;
  verdict: string;
  reason: string;
  next: string;
}

function fixture(t: TestContext, setup: string[] = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "identity-")));
  const restore: (string | Buffer)[] = [];
  t.after(() => {
    for (const path of restore) chmodSync(path, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  const topic = join(root, "harness", "child");
  const other = join(root, "other");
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
  git(...setup, "worktree", "add", "--detach", topic);
  git(...setup, "worktree", "add", "--detach", other);
  const admin = git("-C", other, "rev-parse", "--absolute-git-dir");
  const cliEnv: NodeJS.ProcessEnv = { ...env };
  const rows = async (): Promise<Row[]> => {
    const output = await execChild(
      process.execPath,
      [
        join(import.meta.dirname, "../cli.ts"),
        "worktree",
        "inventory",
        "--repo-dir",
        repo,
        "--default-branch",
        "main",
        "--json",
      ],
      { cwd: repo, env: cliEnv },
    );
    const data = (JSON.parse(output) as { data: Row[] }).data;
    for (const row of data) assert.equal(row.verdict, "keep");
    return data;
  };
  const row = (inventory: Row[], path: string) => {
    const found = inventory.find((entry) => entry.path === path);
    assert.ok(found, path + " is listed");
    return found;
  };
  // Deny traversal for this test only. The cleanup restores it before removal.
  const deny = (path: string | Buffer, mode = 0) => {
    restore.unshift(path);
    chmodSync(path, mode);
  };
  return { root, repo, topic, other, admin, git, cliEnv, rows, row, deny };
}

function unprivileged(t: TestContext): boolean {
  // capability: root bypasses the permission bits these fixtures rely on.
  if (process.getuid?.() === 0) {
    t.skip("This fixture requires a non-root user");
    return false;
  }
  return true;
}

function byteNames(t: TestContext): boolean {
  // capability: other platforms can reject non-UTF-8 filenames or ignore the link limit.
  if (process.platform !== "linux") {
    t.skip("This fixture requires Linux path semantics");
    return false;
  }
  return true;
}

void suite("Git identity fixtures", { concurrency: fixtureConcurrency }, () => {
  // A shared admin keeps both registrations at the identity gate. An unrelated
  // checkout keeps its own verdict.
  for (const locked of [false, true])
    for (const form of [
      "a symlink to the gitfile",
      "a symlink to the admin",
      "CRLF",
      "two newlines",
      "an embedded NUL",
      "a NUL before the newline",
      "a relative gitdir through a symlink and a parent segment",
      "a gitfile symlink at another depth with a relative gitdir",
      "a 1 MiB pointer",
    ] as const)
      void test(
        "WL-unreadable-git-identity detects a shared admin through " +
          form +
          (locked ? " in a locked checkout" : ""),
        async (t) => {
          const { root, topic, other, admin, git, rows, row } = fixture(t);
          const unrelated = join(root, "unrelated");
          git("worktree", "add", "--detach", unrelated);
          const pointer = join(topic, ".git");
          rmSync(pointer);
          if (form === "a symlink to the gitfile") symlinkSync(join(other, ".git"), pointer);
          else if (form === "a symlink to the admin") symlinkSync(admin, pointer);
          else if (form === "a relative gitdir through a symlink and a parent segment") {
            // Git resolves link/.. physically: link/.. is root, not the checkout.
            mkdirSync(join(root, "bridge"));
            symlinkSync(join(root, "bridge"), join(topic, "link"));
            writeFileSync(pointer, "gitdir: link/../repo/.git/worktrees/other\n");
          } else if (form === "a gitfile symlink at another depth with a relative gitdir") {
            // Git resolves from the checkout, two levels below root, not from the link target.
            mkdirSync(join(root, "deep"));
            writeFileSync(
              join(root, "deep", "gitfile"),
              "gitdir: ../../repo/.git/worktrees/other\n",
            );
            symlinkSync(join(root, "deep", "gitfile"), pointer);
          } else if (form === "a 1 MiB pointer") {
            const head = Buffer.from("gitdir: " + admin);
            writeFileSync(
              pointer,
              Buffer.concat([head, Buffer.alloc((1 << 20) - head.length, 10)]),
            );
          } else {
            const endings = {
              CRLF: "\r\n",
              "two newlines": "\n\n",
              "an embedded NUL": "\0ignored\n",
              "a NUL before the newline": "\0\n",
            };
            writeFileSync(pointer, "gitdir: " + admin + endings[form]);
          }
          assert.equal(git("-C", topic, "rev-parse", "--absolute-git-dir"), admin);
          if (locked) git("worktree", "lock", topic);
          const inventory = await rows();
          assert.equal(
            row(inventory, topic).reason,
            locked ? "worktree-lock" : "unreadable-git-identity",
          );
          const peer = row(inventory, other);
          assert.equal(peer.reason, "unreadable-git-identity");
          // A proven collision names each checkout's own lookup.
          assert.ok(peer.next.includes(other) && !peer.next.includes(topic), peer.next);
          assert.notEqual(row(inventory, unrelated).reason, "unreadable-git-identity");
        },
      );

  void test("WL-unreadable-git-identity does not depend on listing order", async (t) => {
    const { topic, other, git, rows, row } = fixture(t);
    // other is listed after topic. Point the later entry at the earlier admin.
    writeFileSync(join(other, ".git"), readFileSync(join(topic, ".git")));
    git("worktree", "lock", other);
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "unreadable-git-identity");
    assert.equal(row(inventory, other).reason, "worktree-lock");
  });

  void test("WL-unreadable-git-identity keeps a NUL padded pointer that Git rejects", async (t) => {
    const { topic, other, admin, git, rows, row } = fixture(t);
    writeFileSync(join(topic, ".git"), "gitdir: " + admin + "\n\0\0");
    // Git keeps the newline before the NUL as part of the path and fails.
    assert.throws(() => git("-C", topic, "rev-parse", "--absolute-git-dir"));
    const inventory = await rows();
    assert.equal(row(inventory, other).reason, "unreadable-git-identity");
    assert.match(row(inventory, other).next, /child/u);
  });

  for (const locked of [false, true])
    for (const unreadable of ["pointer", "checkout", "checkout lookup"] as const)
      void test(
        "WL-" +
          (locked ? "worktree-lock" : "unreadable-git-identity") +
          " keeps peers of a checkout with an unreadable " +
          unreadable,
        async (t) => {
          if (!unprivileged(t)) return;
          const { topic, other, git, rows, row, deny } = fixture(t);
          writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
          if (locked) git("worktree", "lock", topic);
          // A checkout lookup denial lets lstat see the checkout but not its .git.
          if (unreadable === "pointer") deny(join(topic, ".git"));
          else deny(topic, unreadable === "checkout" ? 0 : 0o644);
          const inventory = await rows();
          // Git can also list an untraversable unlocked checkout as prunable.
          if (locked) assert.equal(row(inventory, topic).reason, "worktree-lock");
          const peer = row(inventory, other);
          assert.equal(peer.reason, "unreadable-git-identity");
          assert.ok(peer.next.includes(topic), peer.next);
        },
      );

  for (const locked of [false, true])
    for (const shape of ["an inaccessible parent", "a pointer link", "a gitdir link"] as const)
      void test(
        "WL-" +
          (locked ? "worktree-lock" : "unreadable-git-identity") +
          " keeps peers when a checkout has " +
          shape,
        async (t) => {
          if (!unprivileged(t)) return;
          const { root, topic, other, admin, git, rows, row, deny } = fixture(t);
          const hidden = join(root, "private");
          mkdirSync(hidden);
          let denied = hidden;
          if (shape === "an inaccessible parent") {
            writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
            denied = join(root, "harness");
          } else if (shape === "a pointer link") {
            writeFileSync(join(hidden, "pointer"), readFileSync(join(other, ".git")));
            rmSync(join(topic, ".git"));
            symlinkSync(join(hidden, "pointer"), join(topic, ".git"));
          } else {
            symlinkSync(admin, join(hidden, "alias"));
            writeFileSync(join(topic, ".git"), "gitdir: " + join(hidden, "alias") + "\n");
          }
          // The owner, who can traverse every directory, uses the other admin.
          assert.equal(git("-C", topic, "rev-parse", "--absolute-git-dir"), admin);
          if (locked) git("worktree", "lock", topic);
          deny(denied);
          const inventory = await rows();
          // Git can also list an untraversable unlocked checkout as prunable.
          if (locked) assert.equal(row(inventory, topic).reason, "worktree-lock");
          const peer = row(inventory, other);
          assert.equal(peer.reason, "unreadable-git-identity");
          assert.ok(peer.next.includes(topic), peer.next);
        },
      );

  void test("WL-worktree-lock keeps peers when the link limit hides a checkout", async (t) => {
    if (!byteNames(t)) return;
    const { root, topic, other, admin, git, rows, row } = fixture(t);
    writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
    git("worktree", "lock", topic);
    // The parent needs 40 links and the checkout one more. Two shorter lookups
    // still reach the same checkout and its shared admin.
    renameSync(join(root, "harness"), join(root, "x40"));
    symlinkSync("x1", join(root, "harness"));
    for (let i = 1; i < 40; i++) symlinkSync("x" + (i + 1), join(root, "x" + i));
    renameSync(join(root, "x40", "child"), join(root, "x40", "real"));
    symlinkSync("real", join(root, "x40", "child"));
    assert.throws(() => lstatSync(topic + "/.git"), { code: "ELOOP" });
    assert.equal(git("-C", join(root, "x40", "child"), "rev-parse", "--absolute-git-dir"), admin);
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "worktree-lock");
    assert.equal(row(inventory, other).reason, "unreadable-git-identity");
    assert.ok(row(inventory, other).next.includes(topic));
  });

  void test("WL-worktree-lock keeps peers when NODE_OPTIONS preloads a forged answer", async (t) => {
    if (!unprivileged(t)) return;
    const { root, topic, other, git, cliEnv, rows, row, deny } = fixture(t);
    writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
    git("worktree", "lock", topic);
    // In any evaluated child, claim that every checkout is absent.
    const hook = join(root, "hook.cjs");
    writeFileSync(
      hook,
      [
        'if (typeof process._eval === "string") {',
        '  if (process._eval.includes("SR1")) {',
        "    const n = process.argv.length - 2;",
        '    let out = "";',
        '    for (let i = 0; i < n; i++) out += "SR1 BEGIN " + i + "\\nSR1 ABSENT " + i + " ROOT ENOENT -\\n";',
        '    require("node:fs").writeSync(1, out + "SR1 END " + n + "\\n");',
        "    process.exit(0);",
        "  }",
        "  process.exit(3);",
        "}",
      ].join("\n"),
    );
    cliEnv.NODE_OPTIONS = "--require=" + hook;
    deny(join(root, "harness"));
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "worktree-lock");
    assert.equal(row(inventory, other).reason, "unreadable-git-identity");
    assert.ok(row(inventory, other).next.includes(topic));
  });

  for (const locked of [false, true])
    for (const fault of [
      "private checkout",
      "physical path",
      "pointer value",
      "missing path",
      "symlinked path",
    ] as const)
      void test(
        "WL-non-utf8-registration keeps peers of a " +
          (locked ? "locked " : "") +
          "checkout with non-UTF-8 " +
          fault,
        async (t) => {
          if (!byteNames(t) || !unprivileged(t)) return;
          const { root, repo, topic, other, admin, git, rows, row, deny } = fixture(t);
          writeFileSync(join(topic, ".git"), "gitdir: " + admin + "\n");
          if (locked) git("worktree", "lock", topic);
          const raw = Buffer.concat([Buffer.from(root + "/"), Buffer.from([255])]);
          let listed = topic;
          const registered = (path: Buffer) => {
            writeFileSync(
              join(repo, ".git", "worktrees", "child", "gitdir"),
              Buffer.concat([path, Buffer.from("/.git\n")]),
            );
            listed = "bytes:" + path.toString("hex");
          };
          if (fault === "pointer value") {
            symlinkSync(admin, raw);
            writeFileSync(
              join(topic, ".git"),
              Buffer.concat([Buffer.from("gitdir: "), raw, Buffer.from("\n")]),
            );
          } else if (fault === "missing path" || fault === "symlinked path") {
            // The checkout keeps its own admin, so only its path is in doubt.
            const actual = join(root, "actual");
            renameSync(topic, actual);
            writeFileSync(
              join(actual, ".git"),
              "gitdir: " + join(repo, ".git", "worktrees", "child") + "\n",
            );
            if (fault === "symlinked path") symlinkSync(actual, raw);
            registered(raw);
          } else {
            renameSync(topic, raw);
            if (fault === "physical path") symlinkSync(raw, topic);
            else {
              registered(raw);
              deny(raw);
            }
          }
          const inventory = await rows();
          assert.equal(
            row(inventory, listed).reason,
            listed !== topic
              ? "non-utf8-registration"
              : locked
                ? "worktree-lock"
                : "unreadable-git-identity",
          );
          const peer = row(inventory, other);
          assert.equal(peer.reason, "unreadable-git-identity");
          if (listed !== topic)
            assert.match(peer.next, / worktree list --porcelain -z \| od -An -tx1$/u);
          else assert.ok(peer.next.includes(topic), peer.next);
        },
      );

  void test("WL-worktree-lock ignores a locked checkout that is absent or has no pointer", async (t) => {
    const { root, topic, other, git, rows, row } = fixture(t);
    git("worktree", "lock", topic);
    renameSync(topic, join(root, "saved"));
    const absent = await rows();
    assert.equal(row(absent, topic).reason, "worktree-lock");
    assert.notEqual(row(absent, other).reason, "unreadable-git-identity");
    // An empty mount point: the directory exists without a pointer.
    mkdirSync(topic);
    const empty = await rows();
    assert.equal(row(empty, topic).reason, "worktree-lock");
    assert.notEqual(row(empty, other).reason, "unreadable-git-identity");
  });

  void test("WL-prunable-registration does not block a healthy peer", async (t) => {
    const { root, topic, other, rows, row } = fixture(t);
    renameSync(topic, join(root, "moved"));
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "prunable-registration");
    assert.notEqual(row(inventory, other).reason, "unreadable-git-identity");
  });

  for (const locked of [false, true])
    void test(
      "WL-nested-repository keeps an ancestor whose nested " +
        (locked ? "locked " : "") +
        "registration has no pointer",
      async (t) => {
        const { root, repo, topic, other, git, rows, row } = fixture(t);
        // Move the checkout under other. Git in it climbs to other's admin.
        const nested = join(other, "sub", "child");
        mkdirSync(join(other, "sub"));
        renameSync(topic, join(root, "saved"));
        symlinkSync(nested, topic);
        renameSync(join(root, "saved"), nested);
        rmSync(join(nested, ".git"));
        if (locked) git("worktree", "lock", topic);
        // Hide the move from status so only the descendant check can keep other.
        mkdirSync(join(repo, ".git", "info"), { recursive: true });
        writeFileSync(join(repo, ".git", "info", "exclude"), "sub/\n");
        assert.equal(
          git("-C", nested, "rev-parse", "--absolute-git-dir"),
          git("-C", other, "rev-parse", "--absolute-git-dir"),
        );
        // The classifier finds other's pointer above the nested checkout, so the
        // identity gate keeps every registration before the descendant check.
        const peer = row(await rows(), other);
        assert.equal(peer.reason, "unreadable-git-identity");
        assert.ok(peer.next.includes(topic), peer.next);
      },
    );

  // Git in a checkout without .git climbs to the nearest ancestor with one.
  for (const locked of [false, true])
    void test(
      "WL-unreadable-git-identity keeps peers when a " +
        (locked ? "locked " : "") +
        "checkout without a pointer sits below a copy of another's pointer",
      async (t) => {
        const { root, topic, other, admin, git, rows, row } = fixture(t);
        if (locked) git("worktree", "lock", topic);
        rmSync(join(topic, ".git"));
        copyFileSync(join(other, ".git"), join(root, "harness", ".git"));
        assert.equal(git("-C", topic, "rev-parse", "--absolute-git-dir"), admin);
        const inventory = await rows();
        assert.equal(
          row(inventory, topic).reason,
          locked ? "worktree-lock" : "prunable-registration",
        );
        const peer = row(inventory, other);
        assert.equal(peer.reason, "unreadable-git-identity");
        assert.ok(peer.next.includes(topic), peer.next);
        // Healthy control: with nothing above the checkout, the peer passes.
        rmSync(join(root, "harness", ".git"));
        assert.notEqual(row(await rows(), other).reason, "unreadable-git-identity");
      },
    );

  // Git rejects a .git directory whose HEAD is not a ref or an object name, or
  // whose common directory lacks objects or refs, and searches above it.
  const rejections: [string, (own: string, root: string) => void][] = [
    ["HEAD", (own) => writeFileSync(join(own, "HEAD"), "broken\n")],
    ["commondir", (own) => rmSync(join(own, "commondir"))],
    [
      "commondir naming a directory without objects",
      (own, root) => {
        mkdirSync(join(root, "empty"));
        writeFileSync(join(own, "commondir"), join(root, "empty") + "\n");
      },
    ],
  ];
  for (const locked of [false, true])
    for (const [damage, apply] of rejections)
      void test(
        "WL-unreadable-git-identity Git skips a linked directory with broken " +
          damage +
          (locked ? " under lock" : " without lock"),
        async (t) => {
          const { root, topic, other, admin, git, rows, row } = fixture(t);
          const own = git("-C", topic, "rev-parse", "--absolute-git-dir");
          if (locked) git("worktree", "lock", topic);
          rmSync(join(topic, ".git"));
          symlinkSync(own, join(topic, ".git"));
          apply(own, root);
          copyFileSync(join(other, ".git"), join(root, "harness", ".git"));
          assert.equal(git("-C", topic, "rev-parse", "--absolute-git-dir"), admin);
          const peer = row(await rows(), other);
          assert.equal(peer.reason, "unreadable-git-identity");
          assert.ok(peer.next.includes(topic), peer.next);
        },
      );

  void test("WL-unreadable-git-identity keeps peers when Git rejects the admin a gitfile names", async (t) => {
    const { root, topic, other, git, rows, row } = fixture(t);
    const own = git("-C", topic, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(own, "HEAD"), "broken\n");
    copyFileSync(join(other, ".git"), join(root, "harness", ".git"));
    // Git stops at a gitfile it cannot use: the checkout resolves no admin.
    assert.throws(
      () => git("-C", topic, "rev-parse", "--absolute-git-dir"),
      /not a git repository|gitfile does not point to a valid repository/u,
    );
    const peer = row(await rows(), other);
    assert.equal(peer.reason, "unreadable-git-identity");
    assert.ok(peer.next.includes(topic), peer.next);
  });

  void test("WL-unreadable-git-identity passes a peer when Git keeps a linked directory", async (t) => {
    const { root, topic, other, git, rows, row } = fixture(t);
    const own = git("-C", topic, "rev-parse", "--absolute-git-dir");
    rmSync(join(topic, ".git"));
    symlinkSync(own, join(topic, ".git"));
    copyFileSync(join(other, ".git"), join(root, "harness", ".git"));
    // Git accepts the linked directory and never reads the pointer above it.
    assert.equal(realpathSync(git("-C", topic, "rev-parse", "--absolute-git-dir")), own);
    assert.notEqual(row(await rows(), other).reason, "unreadable-git-identity");
  });

  void test("WL-worktree-lock keeps peers of a checkout that Git treats as foreign", async (t) => {
    const { root, topic, other, admin, git, cliEnv, rows, row } = fixture(t);
    writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
    git("worktree", "lock", topic);
    // Make Git refuse the locked checkout as another user's, wherever it runs,
    // the classifier's empty environment included.
    const bin = join(root, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/sh",
        'for arg in "$(pwd -P)" "$@"; do',
        '  case "$arg" in \'' + topic + "'*) export GIT_TEST_ASSUME_DIFFERENT_OWNER=1 ;; esac",
        "done",
        "exec '" + real + '\' "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    cliEnv.PATH = bin + ":" + (process.env.PATH ?? "");
    const foreign = (...args: string[]) =>
      execFileSync(join(bin, "git"), ["-C", topic, ...args], {
        env: cliEnv,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    // Only an ownership exception lets Git confirm the shared admin.
    assert.throws(() => foreign("rev-parse", "--absolute-git-dir"), /dubious ownership/u);
    assert.equal(foreign("-c", "safe.directory=*", "rev-parse", "--absolute-git-dir"), admin);
    // Git confirms no admin for the checkout it refuses, so every peer is kept
    // and the next command names that checkout.
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "worktree-lock");
    const peer = row(inventory, other);
    assert.equal(peer.reason, "unreadable-git-identity");
    assert.ok(peer.next.includes(topic), peer.next);
  });

  void test("WL-unreadable-git-identity changes no checkout or admin file", async (t) => {
    const { repo, topic, other, git, rows, row } = fixture(t);
    writeFileSync(join(topic, ".git"), readFileSync(join(other, ".git")));
    git("worktree", "lock", topic);
    const snapshot = () =>
      [repo, topic, other].flatMap((dir) =>
        [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((p) => join(dir, p))]
          .sort()
          .map((path) => {
            const { mtimeNs, ctimeNs, ino } = lstatSync(path, { bigint: true });
            return [path, mtimeNs, ctimeNs, ino];
          }),
      );
    const before = snapshot();
    assert.equal(row(await rows(), other).reason, "unreadable-git-identity");
    assert.deepEqual(snapshot(), before);
  });

  void test("WL-unreadable-git-identity gives registrations of one path unique IDs", async (t) => {
    const { repo, topic, other, rows } = fixture(t);
    const unique = await rows();
    // A basename that is unique in the listing is its own ID.
    assert.deepEqual(
      unique.map((entry) => entry.id),
      ["repo", "child", "other"],
    );
    writeFileSync(join(repo, ".git", "worktrees", "child", "gitdir"), join(other, ".git") + "\n");
    const same = (await rows()).filter((entry) => entry.path === other);
    assert.equal(same.length, 2);
    assert.equal(new Set(same.map((entry) => entry.id)).size, 2);
    for (const entry of same) assert.equal(entry.reason, "unreadable-git-identity");
    assert.ok(!same.some((entry) => entry.path === topic));
  });

  void test("WL-unreadable-git-identity keeps both relative registrations after a swap", async (t) => {
    const setup = ["-c", "worktree.useRelativePaths=true"];
    const { root, topic, git, rows, row } = fixture(t, setup);
    const back = readFileSync(
      join(git("-C", topic, "rev-parse", "--absolute-git-dir"), "gitdir"),
      "utf8",
    );
    // capability: older Git versions ignore worktree.useRelativePaths.
    if (back.startsWith("/")) {
      t.skip("Git does not support worktree.useRelativePaths");
      return;
    }
    // A relative gitfile copied to the same depth reaches the same admin.
    const peer = join(root, "harness", "peer");
    git(...setup, "worktree", "add", "--detach", peer);
    writeFileSync(join(topic, ".git"), readFileSync(join(peer, ".git")));
    assert.equal(
      git("-C", topic, "rev-parse", "--absolute-git-dir"),
      git("-C", peer, "rev-parse", "--absolute-git-dir"),
    );
    const inventory = await rows();
    assert.equal(row(inventory, topic).reason, "unreadable-git-identity");
    assert.equal(row(inventory, peer).reason, "unreadable-git-identity");
  });
});
