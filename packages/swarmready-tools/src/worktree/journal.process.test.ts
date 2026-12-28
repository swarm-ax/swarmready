import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { childProcess } from "../test/worktree-process.ts";
import { outsideCanonicalTarget, outsideLstatBatch } from "./git.ts";
import {
  builtInRecoveryCommand,
  builtInRecoveryGuide,
  commitTerminalRecord,
  createDispatchRecord,
  defaultJournalDir,
  dispatchRecordPath,
  displayPathBytes,
  ensureRepoJournalDirectory,
  hashPathBytes,
  journalMaxBytes,
  readDispatchRecord,
  readTerminalRecord,
  terminalRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./journal.ts";
import { isTmpPath } from "./lock-dir.ts";

function nonTmpRoot(): string {
  const candidates = [process.env.RUNNER_TEMP, tmpdir(), "/var/tmp", homedir()];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const real = realpathSync(candidate);
      if (!isTmpPath(real)) return real;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("No writable local directory outside /tmp available for journal tests.");
}

function makeTempRoot(t: TestContext, prefix = "sr-journal-"): string {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), prefix)));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Cleanup errors handled by individual tests restoring modes.
    }
  });
  return root;
}

const sampleHead = "a".repeat(40);
const samplePins = {
  target: { dev: "100", ino: "200", birthtimeNs: "300000000000" },
  gitFile: { dev: "100", ino: "201", birthtimeNs: "300000000001" },
  admin: { dev: "100", ino: "202", birthtimeNs: "300000000002" },
};

void test("O19: hashPathBytes hashes raw OS path bytes matching Python os.fsencode", async (t) => {
  const rawNonUtf8 = Buffer.concat([
    Buffer.from("/worktrees/branch-", "utf8"),
    Buffer.from([0xff, 0xfe, 0x80, 0xc3, 0x28]),
  ]);
  const expected = createHash("sha256").update(rawNonUtf8).digest("hex");
  assert.equal(hashPathBytes(rawNonUtf8), expected);
  // UTF-8 lossy decoding would replace invalid bytes with U+FFFD and change the hash.
  assert.notEqual(hashPathBytes(Buffer.from(rawNonUtf8.toString("utf8"), "utf8")), expected);
  assert.equal(displayPathBytes(rawNonUtf8).valid, false);
  assert.equal(displayPathBytes(rawNonUtf8).display, "bytes:" + rawNonUtf8.toString("hex"));

  // Cross-check directly against Python's hashlib.sha256(os.fsencode(path)) when python3 is present.
  const py = childProcess.spawnSync(
    "python3",
    [
      "-c",
      [
        "import hashlib, os, sys",
        "raw = bytes.fromhex(sys.argv[1])",
        "surrogate = os.fsdecode(raw)",
        "print(hashlib.sha256(os.fsencode(surrogate)).hexdigest())",
      ].join("; "),
      rawNonUtf8.toString("hex"),
    ],
    { encoding: "utf8" },
  );
  if (py.status === 0) {
    assert.equal(py.stdout.trim(), expected);
  }

  // Real non-UTF-8 directory on Linux filesystem round-trips through bounded helpers.
  if (process.platform === "linux") {
    const root = makeTempRoot(t, "sr-o19-");
    const nonUtf8Dir = Buffer.concat([
      Buffer.from(root + "/wt-", "utf8"),
      Buffer.from([0xff, 0xfe]),
    ]);
    mkdirSync(nonUtf8Dir, { mode: 0o700 });
    const canonical = await outsideCanonicalTarget(nonUtf8Dir);
    assert.equal(canonical.ok, true);
    assert.equal(canonical.existed, true);
    assert.equal(canonical.canonical.equals(nonUtf8Dir), true);
    assert.equal(
      hashPathBytes(canonical.canonical),
      createHash("sha256").update(nonUtf8Dir).digest("hex"),
    );
    const [stat] = await outsideLstatBatch([nonUtf8Dir]);
    assert.ok(stat !== undefined);
    assert.equal(stat.status, "present");
    assert.equal(stat.kind, "dir");
  }
});

void test(
  "F23: outsideCanonicalTarget canonicalizes ENOENT targets as realpath(dirname) + basename",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = makeTempRoot(t, "sr-f23-");
    const realParent = join(root, "real-parent");
    const symParent = join(root, "sym-parent");
    mkdirSync(realParent, { mode: 0o700 });
    symlinkSync(realParent, symParent);

    // 1. Regular parent + ENOENT child.
    const missingDirect = await outsideCanonicalTarget(utf8PathBytes(join(realParent, "gone-wt")));
    assert.equal(missingDirect.ok, true);
    assert.equal(missingDirect.existed, false);
    assert.equal(missingDirect.canonical.toString("utf8"), join(realParent, "gone-wt"));

    // 2. Symlinked parent + ENOENT child resolves to realpath(dirname) + basename.
    const missingViaSym = await outsideCanonicalTarget(utf8PathBytes(join(symParent, "gone-wt")));
    assert.equal(missingViaSym.ok, true);
    assert.equal(missingViaSym.existed, false);
    assert.equal(missingViaSym.canonical.toString("utf8"), join(realParent, "gone-wt"));

    // 3. Trailing slashes on ENOENT target still resolve cleanly.
    const trailingSlash = await outsideCanonicalTarget(
      utf8PathBytes(join(symParent, "gone-wt") + "///"),
    );
    assert.equal(trailingSlash.ok, true);
    assert.equal(trailingSlash.existed, false);
    assert.equal(trailingSlash.canonical.toString("utf8"), join(realParent, "gone-wt"));

    // 4. Non-UTF-8 ENOENT basename under symlinked parent preserves raw bytes (O19 + F23).
    const rawMissing = Buffer.concat([
      Buffer.from(symParent + "/gone-", "utf8"),
      Buffer.from([0x80, 0xff]),
    ]);
    const expectedRaw = Buffer.concat([
      Buffer.from(realParent + "/gone-", "utf8"),
      Buffer.from([0x80, 0xff]),
    ]);
    const nonUtf8Missing = await outsideCanonicalTarget(rawMissing);
    assert.equal(nonUtf8Missing.ok, true);
    assert.equal(nonUtf8Missing.existed, false);
    assert.equal(nonUtf8Missing.canonical.equals(expectedRaw), true);

    // 5. Missing ancestor fails ENOENT rather than fabricating a path.
    const missingParent = await outsideCanonicalTarget(
      utf8PathBytes(join(root, "no-such-parent", "gone-wt")),
    );
    assert.equal(missingParent.ok, false);
    assert.equal(missingParent.code, "ENOENT");

    // 6. Reject '.' and '..' basenames on ENOENT paths (avoid path.join collapsing '..').
    const dotDot = await outsideCanonicalTarget(utf8PathBytes(symParent + "/missing-mid/.."));
    assert.equal(dotDot.ok, false);
    assert.equal(dotDot.code, "EINVAL");
    const dot = await outsideCanonicalTarget(utf8PathBytes(symParent + "/missing-mid/."));
    assert.equal(dot.ok, false);
    assert.equal(dot.code, "EINVAL");

    // 7. Existing symlink target resolves via realpath with existed: true.
    const realTarget = join(realParent, "live-wt");
    mkdirSync(realTarget, { mode: 0o700 });
    const existingViaSym = await outsideCanonicalTarget(utf8PathBytes(join(symParent, "live-wt")));
    assert.equal(existingViaSym.ok, true);
    assert.equal(existingViaSym.existed, true);
    assert.equal(existingViaSym.canonical.toString("utf8"), realTarget);
  },
);

void test(
  "O20: journal directory and files enforce owner-only 0700/0600 modes and reject unsafe records",
  { skip: process.platform !== "linux" },
  (t) => {
    const root = makeTempRoot(t, "sr-o20-");
    const journalRoot = join(root, "journal");
    const commonBytes = utf8PathBytes(join(root, "repo", ".git"));
    const targetBytes = utf8PathBytes(join(root, "trees", "wt-a"));
    const adminBytes = utf8PathBytes(join(root, "repo", ".git", "worktrees", "wt-a"));
    const commonHash = hashPathBytes(commonBytes);
    const targetHash = hashPathBytes(targetBytes);

    const record = createDispatchRecord({
      attemptId: "attempt-1",
      generation: "gen-1",
      commonBytes,
      canonicalTargetBytes: targetBytes,
      rawTargetBytes: utf8PathBytes(join(root, "alias", "wt-a")),
      canonicalAdminBytes: adminBytes,
      branch: "feature/test",
      headOid: sampleHead,
      pins: samplePins,
    });

    const written = writeDispatchRecord(journalRoot, record);
    assert.equal(written.ok, true);

    // Verify 0700 on journal root & repo journal dir, and 0600 on record file.
    const rootStat = lstatSync(journalRoot);
    assert.equal(rootStat.mode & 0o777, 0o700);
    const repoDir = join(journalRoot, commonHash);
    const repoStat = lstatSync(repoDir);
    assert.equal(repoStat.mode & 0o777, 0o700);
    const fileStat = lstatSync(written.path);
    assert.equal(fileStat.mode & 0o777, 0o600);
    assert.equal(fileStat.nlink, 1);
    assert.deepEqual(
      readdirSync(repoDir).filter((name) => name.endsWith(".tmp")),
      [],
    );

    // Valid read round-trips rawTargetHex inside canonical-keyed file.
    const read = readDispatchRecord(written.path, {
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    assert.equal(read.status, "ok");
    assert.equal(read.record.attemptId, "attempt-1");
    assert.equal(
      Buffer.from(read.record.rawTargetHex, "hex").toString("utf8"),
      join(root, "alias", "wt-a"),
    );

    // Wrong modes (0644, 0666, 0700) rejected.
    for (const badMode of [0o644, 0o666, 0o700]) {
      chmodSync(written.path, badMode);
      const bad = readDispatchRecord(written.path, {
        expectedCommonHash: commonHash,
        expectedTargetHash: targetHash,
      });
      assert.equal(bad.status, "invalid");
      assert.equal(bad.problem, "mode");
    }
    chmodSync(written.path, 0o600);

    // Foreign owner rejected via euid override.
    const foreign = readDispatchRecord(written.path, {
      euid: () => (process.geteuid?.() ?? 1000) + 1,
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    assert.equal(foreign.status, "invalid");
    assert.equal(foreign.problem, "owner");

    // Hardlink (nlink > 1) rejected.
    const hardlinkPath = join(repoDir, "hardlink-copy.json");
    linkSync(written.path, hardlinkPath);
    try {
      const linked = readDispatchRecord(written.path, {
        expectedCommonHash: commonHash,
        expectedTargetHash: targetHash,
      });
      assert.equal(linked.status, "invalid");
      assert.equal(linked.problem, "hardlink");
    } finally {
      rmSync(hardlinkPath, { force: true });
    }

    // Symlink rejected without following.
    const symlinkPath = join(repoDir, "dispatched-" + "1".repeat(64) + ".json");
    symlinkSync(written.path, symlinkPath);
    const symRead = readDispatchRecord(symlinkPath);
    assert.equal(symRead.status, "invalid");
    assert.equal(symRead.problem, "symlink");
    rmSync(symlinkPath, { force: true });

    // FIFO rejected without blocking.
    const fifoPath = join(repoDir, "dispatched-" + "2".repeat(64) + ".json");
    const mkfifo = childProcess.spawnSync("mkfifo", ["-m", "0600", fifoPath]);
    if (mkfifo.status === 0) {
      const fifoRead = readDispatchRecord(fifoPath);
      assert.equal(fifoRead.status, "invalid");
      assert.equal(fifoRead.problem, "not-regular");
      rmSync(fifoPath, { force: true });
    }

    // Corrupt, truncated, wrong-hash, and oversized files rejected.
    const corruptPath = join(repoDir, "dispatched-" + "3".repeat(64) + ".json");
    writeFileSync(corruptPath, "{not-valid-json", { mode: 0o600 });
    const corruptRead = readDispatchRecord(corruptPath);
    assert.equal(corruptRead.status, "invalid");
    assert.equal(corruptRead.problem, "corrupt");

    // Hash mismatch rejected (cross-target tampering).
    const mismatchRead = readDispatchRecord(written.path, {
      expectedCommonHash: commonHash,
      expectedTargetHash: "f".repeat(64),
    });
    assert.equal(mismatchRead.status, "invalid");
    assert.equal(mismatchRead.problem, "corrupt");

    // Oversized file rejected.
    const hugePath = join(repoDir, "dispatched-" + "4".repeat(64) + ".json");
    writeFileSync(hugePath, "x".repeat(journalMaxBytes + 16), { mode: 0o600 });
    const hugeRead = readDispatchRecord(hugePath);
    assert.equal(hugeRead.status, "invalid");
    assert.equal(hugeRead.problem, "oversized");

    // Commit terminal record writes 0600 file and removes dispatched-*.json.
    const committed = commitTerminalRecord(
      journalRoot,
      record,
      "completed",
      "Clean completion test.",
    );
    assert.equal(committed.ok, true);
    assert.equal(
      readDispatchRecord(dispatchRecordPath(journalRoot, commonBytes, targetBytes)).status,
      "missing",
    );
    const termPath = terminalRecordPath(journalRoot, commonBytes, targetBytes, "completed");
    assert.equal(lstatSync(termPath).mode & 0o777, 0o600);
    const termRead = readTerminalRecord(termPath, "completed", {
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    assert.equal(termRead.status, "ok");
    assert.equal(termRead.record.status, "completed");
    assert.equal(termRead.record.generation, "gen-1");

    // defaultJournalDir respects XDG_STATE_HOME, falls back to HOME, and returns undefined when both unset.
    assert.equal(
      defaultJournalDir({ XDG_STATE_HOME: "/var/state" }),
      "/var/state/swarmready/journal",
    );
    assert.equal(
      defaultJournalDir({ HOME: "/var/state/user" }),
      "/var/state/user/.local/state/swarmready/journal",
    );
    assert.equal(defaultJournalDir({}), undefined);
    assert.equal(defaultJournalDir({ XDG_STATE_HOME: "relative/state" }), undefined);

    // Reject journal root under /tmp.
    const tmpCheck = ensureRepoJournalDirectory(join("/tmp", "sr-bad-journal"), commonBytes);
    assert.equal(tmpCheck.ok, false);
    assert.equal(tmpCheck.code, "tmp");

    // Nit #6: control characters in targetDisplay are rejected on read, and
    // displayPathBytes encodes paths containing control characters as bytes:<hex>.
    const ctrlBytes = Buffer.from("/worktrees/bad\npath\x1b[31m", "utf8");
    const ctrlDisp = displayPathBytes(ctrlBytes);
    assert.equal(ctrlDisp.valid, false);
    assert.equal(ctrlDisp.display, "bytes:" + ctrlBytes.toString("hex"));

    const ctrlRecPath = join(repoDir, "dispatched-" + targetHash + ".json");
    writeFileSync(
      ctrlRecPath,
      JSON.stringify({ ...record, targetDisplay: "/bad\ncontrol" }, null, 2) + "\n",
      { mode: 0o600 },
    );
    const ctrlRead = readDispatchRecord(ctrlRecPath, {
      expectedCommonHash: commonHash,
      expectedTargetHash: targetHash,
    });
    assert.equal(ctrlRead.status, "invalid");
    assert.equal(ctrlRead.problem, "corrupt");
  },
);

void test("F26: built-in H uses ';' to display the journal even on ENOENT target and states branch resolution", (t) => {
  const root = makeTempRoot(t, "sr-f26-");
  const missingTarget = join(root, "gone checkout");
  const journalFile = join(root, "dispatched-sample.json");
  const payload = JSON.stringify({ schema: 1, status: "remove-dispatched", attemptId: "f26-test" });
  writeFileSync(journalFile, payload + "\n", { mode: 0o600 });

  // Built-in H uses ';' (never '&&') and embeds resolution guidance.
  const cmd = builtInRecoveryCommand({
    journalPath: journalFile,
    targetPath: missingTarget,
    branch: "branch4",
  });
  assert.ok(cmd.includes("; cat "), cmd);
  assert.ok(!cmd.includes("&&"), cmd);
  assert.ok(cmd.includes(builtInRecoveryGuide.branch4), cmd);

  // Executing built-in H in /bin/sh when target is ENOENT still shows the journal and exits 0.
  const run = childProcess.spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('"attemptId":"f26-test"'), run.stdout);

  // Every branch has explicit resolution instructions.
  for (const branch of [
    "branch1",
    "branch2",
    "branch3",
    "branch4",
    "superseded",
    "missingAdmin",
    "invalidJournal",
  ] as const) {
    assert.ok(builtInRecoveryGuide[branch].length > 20, branch);
    const branchCmd = builtInRecoveryCommand({
      journalPath: journalFile,
      targetPath: missingTarget,
      branch,
    });
    assert.ok(branchCmd.includes(builtInRecoveryGuide[branch]), branchCmd);
    assert.ok(!branchCmd.includes("&&"), branchCmd);
  }

  // Unsafe journal entry (FIFO/symlink/foreign-owned/wrong-mode) avoids blind cat.
  const unsafeCmd = builtInRecoveryCommand({
    journalPath: journalFile,
    branch: "invalidJournal",
    problem: "not-regular",
  });
  assert.ok(unsafeCmd.startsWith("ls -la "), unsafeCmd);
  assert.ok(!unsafeCmd.includes("cat "), unsafeCmd);

  // Nit #6: missingAdmin without a dispatch file on disk does not cat nonexistent journalPath.
  const noJournalCmd = builtInRecoveryCommand({
    journalPath: join(root, "does-not-exist.json"),
    journalExists: false,
    repoPath: root,
    targetPath: missingTarget,
    branch: "missingAdmin",
  });
  assert.ok(!noJournalCmd.includes("cat "), noJournalCmd);
  assert.ok(!noJournalCmd.includes("does-not-exist.json"), noJournalCmd);
  assert.ok(noJournalCmd.includes(builtInRecoveryGuide.missingAdmin), noJournalCmd);

  // Configured H overrides built-in H unless it contains userinfo.
  assert.equal(
    builtInRecoveryCommand({
      journalPath: journalFile,
      targetPath: missingTarget,
      branch: "branch3",
      configuredH: "my-recovery-tool --inspect",
    }),
    "my-recovery-tool --inspect",
  );
  const rejectedUserinfo = builtInRecoveryCommand({
    journalPath: journalFile,
    targetPath: missingTarget,
    branch: "branch3",
    configuredH: "curl https://user:token@localhost/recover",
  });
  assert.ok(!rejectedUserinfo.includes("token"), rejectedUserinfo);
  assert.ok(rejectedUserinfo.includes("; cat "), rejectedUserinfo);
});

void test(
  "A live dispatch can abort after a checkout rename only in the original journal",
  { skip: process.platform !== "linux" },
  (t) => {
    const root = makeTempRoot(t, "sr-abort-"),
      journal = join(root, "journal"),
      target = join(root, "topic"),
      admin = join(root, "admin");
    const commonBytes = utf8PathBytes(join(root, "common")),
      targetBytes = utf8PathBytes(target);
    for (const path of [target, admin]) mkdirSync(path);
    const record = createDispatchRecord({
      attemptId: "attempt-1",
      commonBytes,
      canonicalTargetBytes: targetBytes,
      rawTargetBytes: targetBytes,
      canonicalAdminBytes: utf8PathBytes(admin),
      branch: null,
      headOid: sampleHead,
      pins: samplePins,
    });
    const dirCheck = { darwinAdmission: true, excluded: [target, admin] };
    const written = writeDispatchRecord(journal, record, dirCheck);
    assert.equal(written.ok, true);
    renameSync(target, target + "-old");
    const repo = join(journal, hashPathBytes(commonBytes));
    renameSync(repo, repo + "-old");
    mkdirSync(repo, { mode: 0o700 });
    const abort = () =>
      commitTerminalRecord(journal, record, "aborted", "Checkout disappeared.", { dirCheck });
    assert.equal(abort().ok, false);
    assert.deepEqual(readdirSync(repo), []);
    rmSync(repo, { recursive: true });
    renameSync(repo + "-old", repo);
    assert.equal(abort().ok, true);
    assert.equal(readDispatchRecord(written.path).status, "missing");
    assert.equal(
      readTerminalRecord(
        terminalRecordPath(journal, commonBytes, targetBytes, "aborted"),
        "aborted",
      ).status,
      "ok",
    );
  },
);
