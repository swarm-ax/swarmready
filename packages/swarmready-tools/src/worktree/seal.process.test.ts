import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import {
  childProcess,
  execFileSync,
  restoreGitTemplate,
  testGitPath,
  withTestGit,
} from "../test/worktree-process.ts";
import { adminAdmissionKey, createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { defaultProcessScanBudgetMs } from "./eligibility.ts";
import { parseGitIndex } from "./git-index.ts";
import { withGitSelection } from "./git-program.ts";
import { InspectionTimeoutError, type PeerGitEntry } from "./git.ts";
import {
  dispatchRecordPath,
  latin1PathBytes,
  readDispatchRecord,
  readTerminalRecord,
  terminalRecordPath,
  utf8PathBytes,
} from "./journal.ts";
import { isTmpPath } from "./lock-dir.ts";
import { parseMounts } from "./mounts.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import {
  buildRecoveryRecord,
  maxRecoveryRecordBytes,
  validateRecoveryRecord,
} from "./recovery-record.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { retire, retireEnvironment } from "./retire.ts";
import { defaultSealBudgetMs, revalidateCandidates } from "./revalidation.ts";
import {
  effectiveSealBudgetMs,
  hashIndexSnapshot,
  sealCandidate,
  type SealCandidateResult,
} from "./seal.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";

const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function nonTmpRoot(): string {
  for (const candidate of [process.env.RUNNER_TEMP, tmpdir(), "/var/tmp", homedir()]) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const real = realpathSync(candidate);
      if (!isTmpPath(real)) return real;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("No writable local directory outside /tmp available for tests.");
}

function agedTree(rootPath: string, ms = Date.now() - 48 * 3600 * 1000) {
  const at = new Date(ms);
  const st = lstatSync(rootPath);
  if (st.isDirectory()) {
    for (const name of readdirSync(rootPath)) agedTree(join(rootPath, name), ms);
  }
  utimesSync(rootPath, at, at);
}

const repoCommit = {
  message: "initial",
  files: { "tracked.txt": "hello world\n", ".gitignore": ".env\ncache/\n" },
};
const repoTemplate = { commit: repoCommit };
const sha256Template = { initArgs: ["-b", "main", "--object-format=sha256"], commit: repoCommit };

function makeFixture(t: TestContext, template = repoTemplate) {
  const root = realpathSync(mkdtempSync(join(nonTmpRoot(), "s4-step6-")));
  t.after(() => {
    const restore = (p: string) => {
      try {
        const st = lstatSync(p);
        if (st.isDirectory()) {
          chmodSync(p, 0o700);
          for (const name of readdirSync(p)) restore(join(p, name));
        }
      } catch {
        // Ignore cleanup errors.
      }
    };
    restore(root);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  const lockDir = join(root, "locks");
  const journalDir = join(root, "journal");
  const configDir = join(root, "config");
  mkdirSync(lockDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(configDir, { mode: 0o700 });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: baseEnv, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  restoreGitTemplate(repo, template);
  const head = git(repo, "rev-parse", "HEAD");
  const common = realpathSync(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const cfgPath = join(configDir, "worktree.json");
  writeFileSync(cfgPath, JSON.stringify({ retire: "advise", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const witnessDir = join(root, "witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  return { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness };
}

void test("Step 6.2 index parser: supports SHA-1 and SHA-256 indexes, v2/v4, and fails closed on split-index or corrupt checksum", (t) => {
  const sha1Fix = makeFixture(t);
  const idx1 = parseGitIndex(readFileSync(join(sha1Fix.common, "index")), 20);
  assert.equal(idx1.ok, true);
  assert.ok(idx1.entries.some((e) => e.path === "tracked.txt"));

  // Corrupt checksum fails closed
  const badBytes = Buffer.from(readFileSync(join(sha1Fix.common, "index")));
  const lastIdx = badBytes.length - 1;
  badBytes[lastIdx] = (badBytes[lastIdx] ?? 0) ^ 0xff;
  const corrupt = parseGitIndex(badBytes, 20);
  assert.equal(corrupt.ok, false);

  // Index v4 (prefix compression)
  sha1Fix.git(sha1Fix.repo, "update-index", "--index-version", "4");
  const idx4 = parseGitIndex(readFileSync(join(sha1Fix.common, "index")), 20);
  assert.equal(idx4.ok, true);
  assert.ok(idx4.entries.some((e) => e.path === "tracked.txt"));

  // Split-index (`link` extension) fails closed
  sha1Fix.git(sha1Fix.repo, "update-index", "--split-index");
  const split = parseGitIndex(readFileSync(join(sha1Fix.common, "index")), 20);
  assert.equal(split.ok, false);

  // SHA-256 repository index
  const sha256Fix = makeFixture(t, sha256Template);
  const idx256 = parseGitIndex(readFileSync(join(sha256Fix.common, "index")), 32);
  assert.equal(idx256.ok, true);
  assert.ok(idx256.entries.some((e) => e.path === "tracked.txt"));
});

void test("Step 6: happy path seals launch payload, persists compact recovery record without secrets, and writes remove-dispatched before diff #5", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wt = join(root, "wt-seal");
  const peer = join(root, "wt-peer");
  git(repo, "worktree", "add", "-b", "seal-b", wt);
  git(repo, "worktree", "add", "-b", "peer-b", peer);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  writeFileSync(join(wt, ".env"), "SECRET_TOKEN=super-secret-value-12345\n");
  mkdirSync(join(wt, "cache"), { recursive: true });
  writeFileSync(join(wt, "cache", "item.bin"), "disposable\n");
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 5000;
  const now = () => releasedAt + 1000;
  const baseMountinfo = [
    "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
    "20 10 0:25 / /proc rw - proc proc rw",
    "",
  ].join("\n");
  const procMount = createLinuxProcessMountProvider({
    readMountinfo: () => baseMountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    }),
  });

  const step5 = await withTestGit(async () => {
    const reval = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      ignored: {
        disposable: ["cache/*"],
        copiedConfig: [".env"],
      },
      forge: {
        repository: "owner/repo",
        maxAgeMs: 60_000,
        now,
        lookup: (b) => ({
          complete: true,
          observedAt: releasedAt + 500,
          expiresAt: releasedAt + 60_000,
          upstream: "present",
          pulls: [
            {
              number: 1,
              repository: "owner/repo",
              branch: b,
              state: "merged",
              head,
              labels: [],
              labelsComplete: true,
            },
          ],
        }),
      },
      processMount: procMount,
      processes: () => ({
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      }),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    });
    const cand = reval.candidates.find((c) => c.target === wt);
    assert.equal(cand?.decision.verdict, "pass");
    assert.ok(reval.peerGitBaseline);

    const sealed = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMountinfo),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: procMount,
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });
    return sealed;
  });

  assert.equal(step5.ok, true);
  assert.ok(existsSync(step5.recoveryRecordPath));
  assert.ok(existsSync(step5.dispatchPath));
  // Checkout was NOT deleted (deletion stays unreachable in S4!)
  assert.equal(existsSync(wt), true);

  // WL-copied-ignored-config: zero secret values in Step 6.4 recovery record!
  const recRaw = readFileSync(step5.recoveryRecordPath, "utf8");
  assert.ok(!recRaw.includes("super-secret-value-12345"));
  const record = JSON.parse(recRaw) as Record<string, unknown>;
  assert.equal(validateRecoveryRecord(record).ok, true);
  for (const normalizedBlobs of [
    { "../outside": "a".repeat(64) },
    { "tracked.txt": "a".repeat(63) },
  ]) {
    assert.equal(validateRecoveryRecord({ ...record, normalizedBlobs }).ok, false);
  }
  assert.ok(recRaw.includes(head));
  assert.ok(recRaw.includes("cache/"));

  // Step 6.5 wrote remove-dispatched before diff #5
  const disp = readDispatchRecord(step5.dispatchPath);
  assert.equal(disp.status, "ok");
  assert.equal(disp.record.headOid, head);
  assert.ok(step5.payload.argv.includes("worktree"));
  assert.ok(step5.payload.argv.includes("remove"));
  assert.equal(step5.payload.lockFds.length, 2);
});

void test("Step 6: F28 diff-before-adopt, F29 diff-before-in-process-read order, F30 unrelated overlay, O3 hash-object, F5 peer .git swap, O10 16 MiB cap, and F16b diff #5 abort", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wt = join(root, "wt-races");
  const peer = join(root, "wt-peer");
  git(repo, "worktree", "add", "-b", "race-b", wt);
  git(repo, "worktree", "add", "-b", "peer-race", peer);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 5000;
  const now = () => releasedAt + 1000;
  const baseMountinfo = [
    "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
    "20 10 0:25 / /proc rw - proc proc rw",
    "",
  ].join("\n");

  await withTestGit(async () => {
    const getReval = () =>
      revalidateCandidates({
        repo,
        cwd: repo,
        defaultBranch: "main",
        refs: [],
        patterns: [],
        ownership: "none",
        minIdleHours: 24,
        releasedAt,
        now,
        stallWitness: witness,
        forge: {
          repository: "owner/repo",
          maxAgeMs: 60_000,
          now,
          lookup: (b) => ({
            complete: true,
            observedAt: releasedAt + 500,
            expiresAt: releasedAt + 60_000,
            upstream: "present",
            pulls: [
              {
                number: 1,
                repository: "owner/repo",
                branch: b,
                state: "merged",
                head,
                labels: [],
                labelsComplete: true,
              },
            ],
          }),
        },
        processMount: createLinuxProcessMountProvider({
          readMountinfo: () => baseMountinfo,
          processSource: () => ({
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: false, exposed: false }),
          }),
        }),
        processes: () => ({
          paths: [],
          complete: true,
          partial: false,
          match: () => ({ active: false, exposed: false }),
        }),
        expectedPinsByTarget: new Map([[wt, pinned.pins]]),
      });

    const reval = await getReval();
    const cand = reval.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined);
    assert.equal(cand.decision.verdict, "pass");
    assert.ok(reval.peerGitBaseline);

    // 1. F28: Step 6.0b binds onto target itself in the scan window -> caught BEFORE adopting baseline!
    let reads = 0;
    const f28Mount = createLinuxProcessMountProvider({
      readMountinfo: () => {
        reads++;
        // Read #1 (6.0a) is clean; Read #2 (6.0b scan) has a bind mount directly onto wt!
        if (reads >= 2)
          return baseMountinfo + "99 10 8:1 /other " + wt + " rw - ext4 /dev/sda1 rw\n";
        return baseMountinfo;
      },
      processSource: () => ({
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      }),
    });
    const mountOptions = {
      candidateIndex: 1,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMountinfo),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: f28Mount,
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    } as const;
    const blockedByMount = await sealCandidate({
      ...mountOptions,
      candidateIndex: 0,
      monotonic: () => 500,
      processScanObservedAt: 499,
      processMount: {
        ...createLinuxProcessMountProvider({
          processSource: () => ({
            paths: [],
            complete: true,
            partial: false,
            match: () => ({
              active: false,
              exposed: true,
              container: true,
              containerMounts: [
                {
                  id: "c1",
                  names: ["metrics"],
                  image: "https://token@localhost/img:v1",
                  source: "/",
                  destination: "/host",
                  mode: "rw" as const,
                },
              ],
            }),
          }),
          readMountinfo: () => baseMountinfo,
        }),
        hasMountExceptions: true,
      },
    });
    assert.equal(blockedByMount.ok, false);
    assert.equal(blockedByMount.reason, "container-mount");
    assert.match(blockedByMount.next, /docker ps && podman ps # .*c1.*\[redacted\].*"rw"/u);
    const f28Res = await sealCandidate(mountOptions);
    assert.equal(f28Res.ok, false);
    assert.equal(f28Res.reason, "mount-changed");

    // 2. F29 (6.3): verify trace order places diff #3a immediately before in-process before-reads
    //    and diff #3b immediately before in-process after-reads (zero helpers between diff and read)!
    const events: string[] = [];
    const f30Mountinfo =
      baseMountinfo +
      "100 10 0:110 / /var/lib/docker/overlay2/u/merged rw - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/A,upperdir=/var/lib/docker/overlay2/u/diff,workdir=/var/lib/docker/overlay2/u/work\n";
    const f29Mount = createLinuxProcessMountProvider({
      readMountinfo: () => f30Mountinfo, // Also proves F30 unrelated overlay does not spuriously fail!
      processSource: () => ({
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      }),
    });
    const f29Res = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMountinfo),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: f29Mount,
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
      onEvent: (ev) => events.push(ev),
    });
    assert.equal(f29Res.ok, true, f29Res.ok ? "" : f29Res.reason + ":" + f29Res.detail);
    // Clean up dispatch file from f29Res before next subcase
    rmSync(f29Res.dispatchPath, { force: true });

    const idx3a = events.indexOf("diff:6.3a");
    const idxBeforeRead = events.indexOf("read:6.3-before");
    const idxRevParse = events.indexOf("helper:6.3-rev-parse");
    const idx3b = events.indexOf("diff:6.3b");
    const idxAfterRead = events.indexOf("read:6.3-after");
    assert.ok(
      idx3a >= 0 && idxBeforeRead === idx3a + 1,
      "diff 6.3a must immediately precede before-reads: " + events.join(","),
    );
    assert.ok(idxRevParse > idxBeforeRead);
    assert.ok(
      idx3b > idxRevParse && idxAfterRead === idx3b + 1,
      "diff 6.3b must immediately precede after-reads: " + events.join(","),
    );

    // 3. F16b: diff #5 fails AFTER remove-dispatched was persisted -> immediately marks record aborted!
    let readCount = 0;
    const f16bMount = createLinuxProcessMountProvider({
      readMountinfo: () => {
        readCount++;
        // Diffs 6.0a (#1), 6.2 (#2), 6.3a (#3), 6.3b (#4), 6.4 (#5) clean; diff 6.5 (#6) has nested mount!
        if (readCount >= 6)
          return baseMountinfo + "150 10 0:99 / " + wt + "/late-mnt rw - tmpfs tmpfs rw\n";
        return baseMountinfo;
      },
      processSource: () => ({
        paths: [],
        complete: true,
        partial: false,
        match: () => ({ active: false, exposed: false }),
      }),
    });
    const f16bRes = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMountinfo),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: f16bMount,
      journalDir,
      userConfigPath: cfgPath,
      now,
      attemptId: "attempt-f16b",
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });
    assert.equal(f16bRes.ok, false);
    assert.equal(f16bRes.reason, "nested-mount");
    assert.equal(
      existsSync(dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(wt))),
      false,
    );
    const aborted = readTerminalRecord(
      terminalRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(wt), "aborted"),
      "aborted",
    );
    assert.equal(aborted.status, "ok");
    assert.equal(aborted.record.status, "aborted");
    assert.equal(aborted.record.attemptId, "attempt-f16b");

    // 4. Step 6.2 same-second restored-mtime tracked edit caught via nsec + O3 hash-object -> tracked-edits!
    const trackedPath = join(wt, "tracked.txt");
    const beforeStat = lstatSync(trackedPath);
    // Same byte length ("HELLO WORLD\n" vs "hello world\n"), restore exact mtime!
    writeFileSync(trackedPath, "HELLO WORLD\n");
    utimesSync(trackedPath, beforeStat.atime, beforeStat.mtime);
    const editRes = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMountinfo),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: createLinuxProcessMountProvider({
        readMountinfo: () => baseMountinfo,
        processSource: () => ({ paths: [], complete: true, partial: false }),
      }),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });
    assert.equal(editRes.ok, false);
    assert.equal(editRes.reason, "tracked-edits");
    assert.ok(editRes.next.includes("status --porcelain --untracked-files=all"));
    // Restore clean tracked.txt
    writeFileSync(trackedPath, "hello world\n");
    utimesSync(trackedPath, beforeStat.atime, beforeStat.mtime);

    // 5. F5 + O9: peer .git repointed to candidate's admin between Step 5 and Step 6.3 -> unreadable-git-identity -> L!
    const peerGit = join(peer, ".git");
    const origPeerGit = readFileSync(peerGit);
    writeFileSync(peerGit, "gitdir: " + admin + "\n");
    try {
      const f5Res = await sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMountinfo),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: reval.peerGitBaseline,
        releasedAt,
        admission,
        hold,
        processMount: createLinuxProcessMountProvider({
          readMountinfo: () => baseMountinfo,
          processSource: () => ({ paths: [], complete: true, partial: false }),
        }),
        journalDir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(f5Res.ok, false);
      assert.equal(f5Res.reason, "unreadable-git-identity");
      assert.ok(f5Res.next.includes("worktree list --porcelain"));
    } finally {
      writeFileSync(peerGit, origPeerGit);
    }

    // 6. O10: ignored manifest exceeding 16 MiB cap returns inspection-incomplete (ignored-manifest-too-large), never record-failed!
    const hugeIgnored = Array.from({ length: 180_000 }, (_, i) => ({
      path: "dir/" + "a".repeat(80) + "/" + i + ".tmp",
      kind: "file",
      size: 1,
      classification: "disposable",
    }));
    const built = buildRecoveryRecord({
      attemptId: "attempt-o10",
      commonBytes: utf8PathBytes(common),
      canonicalTargetBytes: utf8PathBytes(wt),
      rawTargetBytes: utf8PathBytes(wt),
      canonicalAdminBytes: utf8PathBytes(admin),
      pins: pinned.pins,
      pointers: {
        gitFile: "gitdir: " + admin,
        adminGitdir: join(wt, ".git"),
        adminCommondir: "../..",
      },
      branch: "race-b",
      headOid: head,
      sparseConfig: { enabled: false, skipWorktree: [] },
      ignoredEntries: hugeIgnored,
      prunedDisposable: [],
      checkSummaries: { releasedAt, sealedAt: now() },
      maxBytes: maxRecoveryRecordBytes,
    });
    assert.equal(built.ok, false);
    assert.equal(built.reason, "inspection-incomplete");
    assert.equal(built.detail, "ignored-manifest-too-large");
  });
});

void test("Matrix (Step 6): sealCandidate fails closed on unusable journalDir, unreadable/truncated mountinfo, special mountpoints, and never touches advisory cache (O18)", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wt = join(root, "wt-mat6");
  git(repo, "worktree", "add", "-b", "mat6-b", wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 1000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";
  const baseTable = parseMounts(baseMount);
  const cacheFile = join(root, "advisory-cache", "advisory.json");

  await withTestGit(async () => {
    const reval = await revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: {
        repository: "owner/repo",
        maxAgeMs: 60_000,
        now,
        lookup: (branch) => ({
          complete: true,
          observedAt: releasedAt + 200,
          expiresAt: releasedAt + 60_000,
          upstream: "present",
          pulls: [
            {
              number: 1,
              repository: "owner/repo",
              branch,
              state: "merged",
              head,
              labels: [],
              labelsComplete: true,
            },
          ],
        }),
      },
      processes: () => ({ paths: [], complete: true, partial: false }),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    });
    const cand = reval.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined && cand.decision.verdict === "pass");
    assert.ok(reval.peerGitBaseline !== undefined);

    // 1. Unusable journalDir cases -> record-failed
    const regFile = join(root, "state-file");
    writeFileSync(regFile, "not a dir\n");
    const mode000 = join(root, "state-000");
    mkdirSync(mode000, { mode: 0o000 });
    const mode0500 = join(root, "state-0500");
    mkdirSync(mode0500, { mode: 0o500 });
    const realDir = join(root, "state-real");
    mkdirSync(realDir, { mode: 0o700 });
    const symDir = join(root, "state-sym");
    symlinkSync(realDir, symDir);
    const underTmp = "/tmp/swarmready-s4-seal-tmp";
    const overlong = join(root, "a".repeat(300));

    for (const [name, dir] of [
      ["missing-evidence-policy", journalDir],
      ["regular-file", regFile],
      ["file-ancestor", join(regFile, "child")],
      ["mode-000", mode000],
      ["mode-0500", mode0500],
      ["symlink", symDir],
      ["under-tmp", underTmp],
      ["overlong", overlong],
    ] as const) {
      const res = await sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate:
          name === "missing-evidence-policy"
            ? {
                ...cand,
                context: {
                  ...cand.context,
                  evidenceFiles: [
                    { relPath: "tracked.txt", size: lstatSync(join(wt, "tracked.txt")).size },
                  ],
                },
              }
            : cand,
        pins: pinned.pins,
        baselineMountTable: baseTable,
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: reval.peerGitBaseline,
        releasedAt,
        admission,
        hold,
        processMount: createLinuxProcessMountProvider({
          readMountinfo: () => baseMount,
          processSource: () => ({ paths: [], complete: true, partial: false }),
        }),
        journalDir: dir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(res.ok, false, name + " must fail closed in seal");
      assert.equal(
        res.reason,
        name === "missing-evidence-policy" ? "evidence-export-proof" : "record-failed",
        name,
      );
    }

    // 2. Unreadable / truncated mountinfo -> unknown-checkout-process
    for (const [label, reader] of [
      [
        "unreadable",
        () => {
          throw new Error("EACCES: permission denied");
        },
      ],
      ["truncated", () => "10 1 8:1 / / rw\n"],
    ] as const) {
      const mRes = await sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: baseTable,
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: reval.peerGitBaseline,
        releasedAt,
        admission,
        hold,
        processMount: createLinuxProcessMountProvider({
          readMountinfo: reader,
          processSource: () => ({ paths: [], complete: true, partial: false }),
        }),
        journalDir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(mRes.ok, false, label);
      assert.equal(mRes.reason, "unknown-checkout-process", label);
    }

    // 3. Nested mountpoint with spaces, newline, non-UTF-8 bytes -> nested-mount with escaped next
    const nestedMountinfo =
      baseMount + `95 10 0:99 / ${wt}/dir\\040space\\012line\\377 rw - tmpfs tmpfs rw\n`;
    const nRes = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: baseTable,
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: createLinuxProcessMountProvider({
        readMountinfo: () => nestedMountinfo,
        processSource: () => ({ paths: [], complete: true, partial: false }),
      }),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });
    assert.equal(nRes.ok, false);
    assert.equal(nRes.reason, "nested-mount");
    assert.ok(!nRes.next.includes("\n") && !nRes.next.includes("\uFFFD"));

    // 4. Clean seal succeeds and never creates advisory cache (O18)
    const cleanSeal = await sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: baseTable,
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: reval.peerGitBaseline,
      releasedAt,
      admission,
      hold,
      processMount: createLinuxProcessMountProvider({
        readMountinfo: () => baseMount,
        processSource: () => ({ paths: [], complete: true, partial: false }),
      }),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });
    assert.equal(cleanSeal.ok, true);
    assert.equal(existsSync(cacheFile), false);
  });
});

function makePassForge(head: string, releasedAt: number, now: () => number) {
  return {
    repository: "owner/repo",
    maxAgeMs: 60_000,
    now,
    lookup: (branch: string) => ({
      complete: true,
      observedAt: releasedAt + 200,
      expiresAt: releasedAt + 60_000,
      upstream: "present" as const,
      pulls: [
        {
          number: 1,
          repository: "owner/repo",
          branch,
          state: "merged" as const,
          head,
          labels: [],
          labelsComplete: true,
        },
      ],
    }),
  };
}

function makeCleanProcMount(mountinfo: string) {
  return createLinuxProcessMountProvider({
    readMountinfo: () => mountinfo,
    processSource: () => ({
      paths: [],
      complete: true,
      partial: false,
      match: () => ({ active: false, exposed: false }),
    }),
  });
}

void test("r1 Item 1 (BLOCKING data loss): real git worktree remove deletes modified skip-worktree file without warning, and sealCandidate must refuse non-sparse or materialized skip-worktree", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);

  // Part A: Reproduce REAL `git worktree remove` (unforced) silently deleting a modified skip-worktree file
  const wtDemo = join(root, "wt-skip-demo");
  git(repo, "worktree", "add", "-b", "skip-demo", wtDemo);
  git(wtDemo, "update-index", "--skip-worktree", "tracked.txt");
  writeFileSync(join(wtDemo, "tracked.txt"), "UNCOMMITTED SKIP-WORKTREE DATA\n");
  const rmOut = childProcess.spawnSync("git", ["worktree", "remove", wtDemo], {
    cwd: repo,
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(rmOut.status, 0, "unforced git worktree remove must succeed: " + rmOut.stderr);
  assert.equal(rmOut.stderr.trim(), "", "unforced git worktree remove prints no warning");
  assert.equal(existsSync(wtDemo), false, "modified skip-worktree file was silently deleted");

  // Part B: Pass Step 5 cleanly on wtSeal, then mark tracked.txt skip-worktree and modify it
  const wtSeal = join(root, "wt-skip-seal");
  git(repo, "worktree", "add", "-b", "skip-seal", wtSeal);
  const admin = realpathSync(git(wtSeal, "rev-parse", "--absolute-git-dir"));
  agedTree(wtSeal);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wtSeal), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wtSeal), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wtSeal, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wtSeal);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const sealPeerBaseline = reval.peerGitBaseline;
  assert.ok(sealPeerBaseline !== undefined);

  // Mark skip-worktree and modify tracked.txt (non-sparse worktree)
  git(wtSeal, "update-index", "--skip-worktree", "tracked.txt");
  writeFileSync(join(wtSeal, "tracked.txt"), "VALUABLE UNCOMMITTED WORK\n");

  const nonSparseRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: sealPeerBaseline,
      releasedAt,
      admission,
      hold,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(nonSparseRes.ok, false, "sealCandidate must NOT ok on modified skip-worktree file");
  assert.equal(nonSparseRes.reason, "hidden-index-edits");

  // Part C: Real sparse checkout where out-of-cone skip-worktree file is absent -> ok; materialized -> rejected
  mkdirSync(join(repo, "keep"), { recursive: true });
  mkdirSync(join(repo, "omit"), { recursive: true });
  writeFileSync(join(repo, "keep", "in.txt"), "in\n");
  writeFileSync(join(repo, "omit", "out.txt"), "out\n");
  git(repo, "add", "keep/in.txt", "omit/out.txt");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "add sparse dirs",
  );
  const sparseHead = git(repo, "rev-parse", "HEAD");
  const wtSparse = join(root, "wt-sparse");
  git(repo, "worktree", "add", "--no-checkout", "-b", "sparse-b", wtSparse);
  git(wtSparse, "sparse-checkout", "init", "--cone");
  git(wtSparse, "sparse-checkout", "set", "keep");
  git(wtSparse, "checkout");
  const sparseAdmin = realpathSync(git(wtSparse, "rev-parse", "--absolute-git-dir"));
  agedTree(wtSparse);
  agedTree(sparseAdmin);

  const sparsePins = await captureCheckoutPins(utf8PathBytes(wtSparse), utf8PathBytes(sparseAdmin));
  assert.equal(sparsePins.ok, true);
  const sparseHold = await admission.acquire(
    [pathAdmissionKey(common, wtSparse), adminAdmissionKey(common, sparseAdmin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(sparseHold);
  t.after(() => admission.release(sparseHold));

  const sparseReval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(sparseHead, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wtSparse, sparsePins.pins]]),
    }),
  );
  const sparseCand = sparseReval.candidates.find((c) => c.target === wtSparse);
  assert.ok(sparseCand !== undefined && sparseCand.decision.verdict === "pass");
  const sparsePeerBaseline = sparseReval.peerGitBaseline;
  assert.ok(sparsePeerBaseline !== undefined);
  assert.equal(existsSync(join(wtSparse, "omit", "out.txt")), false);

  // Absent out-of-cone skip-worktree file -> seals cleanly
  const sparseClean = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: sparseCand,
      pins: sparsePins.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: sparseReval.processScanObservedAt,
      peerGitBaseline: sparsePeerBaseline,
      releasedAt,
      admission,
      hold: sparseHold,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(
    sparseClean.ok,
    true,
    sparseClean.ok ? "" : sparseClean.reason + ":" + sparseClean.detail,
  );
  rmSync(sparseClean.dispatchPath, { force: true });

  // Materialize out-of-cone skip-worktree file on disk after Step 5 -> must fail closed!
  mkdirSync(join(wtSparse, "omit"), { recursive: true });
  writeFileSync(join(wtSparse, "omit", "out.txt"), "MATERIALIZED\n");
  const sparseMat = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: sparseCand,
      pins: sparsePins.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: sparseReval.processScanObservedAt,
      peerGitBaseline: sparsePeerBaseline,
      releasedAt,
      admission,
      hold: sparseHold,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(sparseMat.ok, false, "materialized skip-worktree path must not seal ok");
  assert.equal(sparseMat.reason, "hidden-index-edits");
});

void test("r1 Item 2 (BLOCKING false-pass): Step 6.2 rejects git add of an edit and git rm --cached + rm after Step 5", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wtAdd = join(root, "wt-staged-add");
  const wtRm = join(root, "wt-staged-rm");
  git(repo, "worktree", "add", "-b", "staged-add", wtAdd);
  git(repo, "worktree", "add", "-b", "staged-rm", wtRm);
  const adminAdd = realpathSync(git(wtAdd, "rev-parse", "--absolute-git-dir"));
  const adminRm = realpathSync(git(wtRm, "rev-parse", "--absolute-git-dir"));
  agedTree(wtAdd);
  agedTree(adminAdd);
  agedTree(wtRm);
  agedTree(adminRm);

  const pinsAdd = await captureCheckoutPins(utf8PathBytes(wtAdd), utf8PathBytes(adminAdd));
  const pinsRm = await captureCheckoutPins(utf8PathBytes(wtRm), utf8PathBytes(adminRm));
  assert.equal(pinsAdd.ok, true);
  assert.equal(pinsRm.ok, true);

  const admission = createLinuxAdmissionProvider({ lockDir });
  const holdAdd = await admission.acquire(
    [pathAdmissionKey(common, wtAdd), adminAdmissionKey(common, adminAdd)],
    "exclusive",
    performance.now() + 2000,
  );
  const holdRm = await admission.acquire(
    [pathAdmissionKey(common, wtRm), adminAdmissionKey(common, adminRm)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(holdAdd && holdRm);
  t.after(async () => {
    await admission.release(holdAdd);
    await admission.release(holdRm);
  });

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([
        [wtAdd, pinsAdd.pins],
        [wtRm, pinsRm.pins],
      ]),
    }),
  );
  const candAdd = reval.candidates.find((c) => c.target === wtAdd);
  const candRm = reval.candidates.find((c) => c.target === wtRm);
  assert.ok(candAdd !== undefined && candAdd.decision.verdict === "pass");
  assert.ok(candRm !== undefined && candRm.decision.verdict === "pass");
  const item2PeerBaseline = reval.peerGitBaseline;
  assert.ok(item2PeerBaseline !== undefined);
  const step5DigestAdd = hashIndexSnapshot(adminAdd);
  assert.ok(step5DigestAdd !== undefined);

  // Scenario 1: `git add` of an edit after Step 5
  writeFileSync(join(wtAdd, "tracked.txt"), "staged edit after step 5\n");
  git(wtAdd, "add", "tracked.txt");
  const addRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: candAdd,
      pins: pinsAdd.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: item2PeerBaseline,
      releasedAt,
      admission,
      hold: holdAdd,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(addRes.ok, false, "staged edit via git add after Step 5 must fail seal");
  assert.equal(addRes.reason, "tracked-edits");

  // Scenario 1b: Revert content to HEAD but index bytes changed vs Step 5 snapshot -> caught by step5IndexDigest
  writeFileSync(join(wtAdd, "tracked.txt"), "hello world\n");
  git(wtAdd, "add", "tracked.txt");
  const digestDriftRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: candAdd,
      pins: pinsAdd.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: item2PeerBaseline,
      step5IndexDigest: step5DigestAdd,
      releasedAt,
      admission,
      hold: holdAdd,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(digestDriftRes.ok, false, "index mutation vs Step 5 digest must fail seal");
  assert.equal(digestDriftRes.reason, "tracked-edits");

  // Scenario 2: `git rm --cached` + `rm` after Step 5
  git(wtRm, "rm", "--cached", "tracked.txt");
  rmSync(join(wtRm, "tracked.txt"), { force: true });
  const rmRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: candRm,
      pins: pinsRm.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: item2PeerBaseline,
      releasedAt,
      admission,
      hold: holdRm,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(rmRes.ok, false, "git rm --cached + rm after Step 5 must fail seal");
  assert.equal(rmRes.reason, "tracked-edits");
});

void test("r1 Items 3 & 4: lookupIdentities and stalled helpers are bounded by D_seal and return inspection-timeout", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const realGit = await testGitPath();
  assert.ok(realGit !== undefined);
  const wt = join(root, "wt-timeout");
  const peer = join(root, "wt-peer-timeout");
  git(repo, "worktree", "add", "-b", "to-b", wt);
  git(repo, "worktree", "add", "-b", "to-peer", peer);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wt);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const item34PeerBaseline = reval.peerGitBaseline;
  assert.ok(item34PeerBaseline !== undefined);

  // Item 3: Stall identity-worker's `git --no-optional-locks rev-parse --absolute-git-dir` after peer drift
  const peerGit = join(peer, ".git");
  const origPeerGit = readFileSync(peerGit);
  writeFileSync(peerGit, origPeerGit.toString("utf8").trim() + "\n\n");

  const stallBin = join(root, "stall-id-bin");
  mkdirSync(stallBin, { mode: 0o700 });
  const stallGit = join(stallBin, "git");
  writeFileSync(
    stallGit,
    `#!/bin/sh\ncase "$*" in\n  *"--no-optional-locks rev-parse --absolute-git-dir"*) exec /bin/sleep 5 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o700 },
  );

  const savedPath = process.env.PATH;
  process.env.PATH = stallBin + ":" + (savedPath ?? "");
  let idElapsed = 0;
  let idRes: Awaited<ReturnType<typeof sealCandidate>>;
  try {
    const resolveAfterDrift = (sealBudgetMs: number) =>
      withGitSelection(() =>
        sealCandidate({
          candidateIndex: 0,
          repo,
          common,
          candidate: cand,
          pins: pinned.pins,
          baselineMountTable: parseMounts(baseMount),
          processScanObservedAt: reval.processScanObservedAt,
          peerGitBaseline: item34PeerBaseline,
          releasedAt,
          admission,
          hold,
          processMount: makeCleanProcMount(baseMount),
          journalDir,
          userConfigPath: cfgPath,
          sealBudgetMs,
          now,
          retryCommand: "R",
          recoveryCommand: "H",
          exportCommand: "E",
        }),
      );
    const start = performance.now();
    idRes = await resolveAfterDrift(300);
    idElapsed = performance.now() - start;

    // The worker runs out of its own Git budget before the outer seal deadline.
    const workerTimeout = await resolveAfterDrift(5000);
    assert.equal(workerTimeout.ok, false);
    assert.equal(workerTimeout.reason, "inspection-timeout");
    assert.equal(workerTimeout.next, "R");
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(idRes.ok, false);
  assert.equal(
    idRes.reason,
    "inspection-timeout",
    "stalled lookupIdentities must report inspection-timeout",
  );
  assert.ok(
    idElapsed < 1100,
    `lookupIdentities must be bounded by D_seal (300ms), took ${Math.round(idElapsed)}ms`,
  );

  // Item 4: Stalled `worktree list` helper past D_seal must report inspection-timeout (not checkout-changed)
  writeFileSync(peerGit, origPeerGit);
  const stallListBin = join(root, "stall-list-bin");
  mkdirSync(stallListBin, { mode: 0o700 });
  writeFileSync(
    join(stallListBin, "git"),
    `#!/bin/sh\ncase "$*" in\n  *"worktree list"*) sleep 5; exit 1 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o700 },
  );
  process.env.PATH = stallListBin + ":" + (savedPath ?? "");
  let listRes: Awaited<ReturnType<typeof sealCandidate>>;
  try {
    listRes = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: item34PeerBaseline,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        sealBudgetMs: 250,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(listRes.ok, false);
  assert.equal(
    listRes.reason,
    "inspection-timeout",
    "stalled worktree list must report inspection-timeout",
  );
});

void test("r1 Item 5: peer-to-peer .git swap (peer1/.git pointed at peer2's admin) fails closed with unreadable-git-identity", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wt = join(root, "wt-self");
  const peer1 = join(root, "wt-peer1");
  const peer2 = join(root, "wt-peer2");
  git(repo, "worktree", "add", "-b", "self-b", wt);
  git(repo, "worktree", "add", "-b", "peer1-b", peer1);
  git(repo, "worktree", "add", "-b", "peer2-b", peer2);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  const peer2Admin = realpathSync(git(peer2, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wt);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const item5PeerBaseline = reval.peerGitBaseline;
  assert.ok(item5PeerBaseline !== undefined);

  // Swap peer1/.git to point at peer2's admin (self's admin is untouched!)
  const peer1Git = join(peer1, ".git");
  const origPeer1Git = readFileSync(peer1Git);
  writeFileSync(peer1Git, "gitdir: " + peer2Admin + "\n");
  try {
    const res = await withTestGit<SealCandidateResult>(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: item5PeerBaseline,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(res.ok, false, "peer1 -> peer2 admin swap must fail closed");
    assert.equal(res.reason, "unreadable-git-identity");
  } finally {
    writeFileSync(peer1Git, origPeer1Git);
  }
});

void test("r1 Item 7 (mutants): D_seal budget gates, dispatch-before-diff5 with aborted, O10 6.2 16 MiB tracked-file cap, F5 peerPointsToAdmin without drift, and F30 overlapping overlay in seal", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const wt = join(root, "wt-mut");
  const peer = join(root, "wt-mut-peer");
  git(repo, "worktree", "add", "-b", "mut-b", wt);
  git(repo, "worktree", "add", "-b", "mut-peer-b", peer);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wt);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const item7PeerBaseline = reval.peerGitBaseline;
  assert.ok(item7PeerBaseline !== undefined);

  // 1. D_seal budget expiry at each checkpoint (6.0a, 6.2, 6.3, 6.4, 6.5) -> inspection-timeout
  //    AND at 6.5 verifies remove-dispatched existed BEFORE diff #5 and is converted to aborted!
  for (const expireAtEvent of ["diff:6.0a", "diff:6.2", "diff:6.4", "diff:6.5"] as const) {
    let clockVal = 1000;
    let dispatchExistedAtDiff5 = false;
    const runExpiry = (): Promise<SealCandidateResult> =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: item7PeerBaseline,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        sealBudgetMs: 500,
        monotonic: () => clockVal,
        now,
        attemptId: "att-" + expireAtEvent.replace(/[^a-z0-9]/gu, "-"),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
        onEvent: (ev: string) => {
          if (ev === "diff:6.5") {
            dispatchExistedAtDiff5 = existsSync(
              dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(wt)),
            );
          }
          if (ev === expireAtEvent) clockVal = 2000;
        },
      });
    const res: SealCandidateResult = await withTestGit(runExpiry);
    assert.equal(res.ok, false, expireAtEvent);
    assert.equal(res.reason, "inspection-timeout", expireAtEvent);
    if (expireAtEvent === "diff:6.5") {
      assert.equal(
        dispatchExistedAtDiff5,
        true,
        "remove-dispatched MUST be written BEFORE diff #5 runs",
      );
      assert.equal(
        existsSync(dispatchRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(wt))),
        false,
        "expired diff #5 must clear remove-dispatched",
      );
      const term = readTerminalRecord(
        terminalRecordPath(journalDir, utf8PathBytes(common), utf8PathBytes(wt), "aborted"),
        "aborted",
      );
      assert.equal(term.status, "ok");
    }
  }

  // 2. F30-ignore-all mutant killed inside sealCandidate: overlapping overlay -> mount-changed
  const overlapOverlay =
    baseMount +
    `101 10 0:111 / /mnt/ov rw - overlay overlay rw,lowerdir=${wt},upperdir=/var/lib/ov/u,workdir=/var/lib/ov/w\n`;
  const ovRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: item7PeerBaseline,
      releasedAt,
      admission,
      hold,
      processMount: makeCleanProcMount(overlapOverlay),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(ovRes.ok, false, "F30 overlapping overlay must fail seal");
  assert.equal(ovRes.reason, "mount-changed");

  // 3. F5 peerPointsToAdmin killed even when peer/.git matches peerGitBaseline (no drift!)
  const peerGit = join(peer, ".git");
  const origPeerGit = readFileSync(peerGit);
  writeFileSync(peerGit, "gitdir: " + admin + "\n");
  try {
    const peerSt = lstatSync(peerGit, { bigint: true });
    const fakeBaseline = {
      rawPaths: item7PeerBaseline.rawPaths,
      entries: item7PeerBaseline.entries.map((ent, idx) => {
        const rawP = item7PeerBaseline.rawPaths[idx];
        if (rawP !== undefined && rawP.toString("utf8") === peer) {
          return {
            status: "file" as const,
            dev: String(peerSt.dev),
            ino: String(peerSt.ino),
            size: Number(peerSt.size),
            mode: Number(peerSt.mode),
            contentHex: Buffer.from("gitdir: " + admin + "\n", "utf8").toString("hex"),
          };
        }
        return ent;
      }),
    };
    const f5NoDrift = await withTestGit(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: fakeBaseline,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(f5NoDrift.ok, false, "peerPointsToAdmin must trigger even without baseline drift");
    assert.equal(f5NoDrift.reason, "unreadable-git-identity");
  } finally {
    writeFileSync(peerGit, origPeerGit);
  }

  // 4. O10 6.2 tracked-file 16 MiB cap: tracked file > 16 MiB needing hash fails closed with inspection-incomplete
  const bigPath = join(repo, "big.bin");
  writeFileSync(bigPath, Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
  git(repo, "add", "big.bin");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "big tracked file",
  );
  const bigHead = git(repo, "rev-parse", "HEAD");
  const wtBig = join(root, "wt-big");
  git(repo, "worktree", "add", "-b", "big-b", wtBig);
  const adminBig = realpathSync(git(wtBig, "rev-parse", "--absolute-git-dir"));
  agedTree(wtBig);
  agedTree(adminBig);
  const pinsBig = await captureCheckoutPins(utf8PathBytes(wtBig), utf8PathBytes(adminBig));
  assert.equal(pinsBig.ok, true);
  const holdBig = await admission.acquire(
    [pathAdmissionKey(common, wtBig), adminAdmissionKey(common, adminBig)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(holdBig);
  t.after(() => admission.release(holdBig));
  const revalBig = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(bigHead, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wtBig, pinsBig.pins]]),
    }),
  );
  const candBig = revalBig.candidates.find((c) => c.target === wtBig);
  assert.ok(candBig !== undefined && candBig.decision.verdict === "pass");
  const bigPeerBaseline = revalBig.peerGitBaseline;
  assert.ok(bigPeerBaseline !== undefined);
  // Bump mtime of big.bin so Step 6.2 stat-cache misses and attempts bounded hash read (>16 MiB cap)
  const bigWtFile = join(wtBig, "big.bin");
  const bigSt = lstatSync(bigWtFile);
  utimesSync(bigWtFile, new Date(bigSt.atimeMs), new Date(bigSt.mtimeMs + 2000));
  const bigRes = await withTestGit(() =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: candBig,
      pins: pinsBig.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: revalBig.processScanObservedAt,
      peerGitBaseline: bigPeerBaseline,
      releasedAt,
      admission,
      hold: holdBig,
      processMount: makeCleanProcMount(baseMount),
      journalDir,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    }),
  );
  assert.equal(bigRes.ok, false, ">16 MiB tracked file hash read must fail closed");
  assert.equal(bigRes.reason, "inspection-incomplete");
});

for (const location of ["admin/info", "common/info", "target"]) {
  void test(`Step 6.2 handles ${location} gitattributes lookup errors`, async (t) => {
    const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
    const wt = join(root, "wt-attrs");
    git(repo, "worktree", "add", "-b", "attrs", wt);
    const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
    agedTree(wt);
    agedTree(admin);

    const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
    assert.equal(pinned.ok, true);
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 2000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));

    const releasedAt = Date.now() - 2000;
    const now = () => releasedAt + 500;
    const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

    const reval = await withTestGit(() =>
      revalidateCandidates({
        repo,
        cwd: repo,
        defaultBranch: "main",
        refs: [],
        patterns: [],
        ownership: "none",
        minIdleHours: 24,
        releasedAt,
        now,
        stallWitness: witness,
        forge: makePassForge(head, releasedAt, now),
        processMount: makeCleanProcMount(baseMount),
        expectedPinsByTarget: new Map([[wt, pinned.pins]]),
      }),
    );
    const cand = reval.candidates.find((c) => c.target === wt);
    assert.ok(cand !== undefined && cand.decision.verdict === "pass");
    const peerGitBaseline = reval.peerGitBaseline;
    assert.ok(peerGitBaseline !== undefined);

    const runSeal = () =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: peerGitBaseline,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });

    if (location === "admin/info") {
      writeFileSync(join(admin, "info"), "not a directory");
      const result = await withTestGit(runSeal);
      assert.equal(result.ok, true, JSON.stringify(result));
      return;
    }
    const dir = location === "target" ? wt : join(common, "info");
    chmodSync(dir, 0o000);
    try {
      const result = await withTestGit(runSeal);
      assert.deepEqual(result, {
        ok: false,
        reason: "inspection-incomplete",
        next: "R",
        detail: "cannot inspect gitattributes at 6.2",
      });
    } finally {
      chmodSync(dir, 0o755);
    }
  });
}

void test("r1 Item 8 (unusable-environment matrix): unreadable index, unreadable sparse config, mode-000 .git file, missing git on PATH, and CLI worktree inventory --json after seal without S5", async (t) => {
  const { root, repo, common, cfgPath, git, witness } = makeFixture(t);
  mkdirSync(join(repo, "keep"), { recursive: true });
  mkdirSync(join(repo, "omit"), { recursive: true });
  writeFileSync(join(repo, "keep", "in.txt"), "in\n");
  writeFileSync(join(repo, "omit", "out.txt"), "out\n");
  git(repo, "add", "keep/in.txt", "omit/out.txt");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "matrix commit",
  );
  const head = git(repo, "rev-parse", "HEAD");

  const wt = join(root, "wt-mat8");
  git(repo, "worktree", "add", "--no-checkout", "-b", "mat8-b", wt);
  git(wt, "sparse-checkout", "init", "--cone");
  git(wt, "sparse-checkout", "set", "keep");
  git(wt, "checkout");
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const stateRoot = join(root, "xdg-state");
  const xdgLocks = join(stateRoot, "swarmready", "worktree-locks");
  const xdgJournal = join(stateRoot, "swarmready", "journal");
  mkdirSync(xdgLocks, { recursive: true, mode: 0o700 });
  mkdirSync(xdgJournal, { recursive: true, mode: 0o700 });

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir: xdgLocks });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  let holdReleased = false;
  t.after(async () => {
    if (!holdReleased) await admission.release(hold);
  });

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wt);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const item8PeerBaseline = reval.peerGitBaseline;
  assert.ok(item8PeerBaseline !== undefined);

  const runSeal = () =>
    sealCandidate({
      candidateIndex: 0,
      repo,
      common,
      candidate: cand,
      pins: pinned.pins,
      baselineMountTable: parseMounts(baseMount),
      processScanObservedAt: reval.processScanObservedAt,
      peerGitBaseline: item8PeerBaseline,
      releasedAt,
      admission,
      hold,
      processMount: makeCleanProcMount(baseMount),
      journalDir: xdgJournal,
      userConfigPath: cfgPath,
      now,
      retryCommand: "R",
      recoveryCommand: "H",
      exportCommand: "E",
    });

  // 1. Unreadable admin/index (mode 000) -> inspection-incomplete
  const idxPath = join(admin, "index");
  chmodSync(idxPath, 0o000);
  try {
    const res = await withTestGit(runSeal);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "inspection-incomplete");
  } finally {
    chmodSync(idxPath, 0o600);
  }

  // 2. Unreadable sparse-checkout config (mode 000) -> inspection-incomplete (must NOT silently ok!)
  const sparsePath = join(admin, "info", "sparse-checkout");
  chmodSync(sparsePath, 0o000);
  try {
    const res = await withTestGit(runSeal);
    assert.equal(res.ok, false, "unreadable sparse-checkout config must fail closed");
    assert.equal(res.reason, "inspection-incomplete");
  } finally {
    chmodSync(sparsePath, 0o600);
  }

  // 3. Mode-000 `.git` file -> checkout-changed
  const dotGit = join(wt, ".git");
  chmodSync(dotGit, 0o000);
  try {
    const res = await withTestGit(runSeal);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "checkout-changed", res.detail);
  } finally {
    chmodSync(dotGit, 0o644);
  }

  // 4. Missing `git` binary on PATH -> unreadable-git-identity
  const emptyBin = join(root, "empty-bin");
  mkdirSync(emptyBin, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    const res = await withGitSelection(runSeal);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "unreadable-git-identity");
  } finally {
    process.env.PATH = savedPath;
  }

  // 5. Real seal followed by CLI `worktree inventory --json` when S5 never ran (orphan remove-dispatched)
  const sealed = await withTestGit(runSeal);
  assert.equal(sealed.ok, true);
  assert.equal(existsSync(wt), true);
  await admission.release(hold);
  holdReleased = true;

  const cliPath = resolve(dirname(import.meta.filename), "../cli.ts");
  const cliOut = childProcess.spawnSync(
    process.execPath,
    [
      cliPath,
      "worktree",
      "inventory",
      "--json",
      "--repo-dir",
      repo,
      "--ownership",
      "none",
      "--default-branch",
      "main",
      "--min-idle-hours",
      "24",
    ],
    {
      cwd: repo,
      env: { ...baseEnv, XDG_STATE_HOME: stateRoot },
      encoding: "utf8",
    },
  );
  assert.equal(
    cliOut.status,
    0,
    "CLI inventory after orphan seal with intact checkout exits 0: " + cliOut.stderr,
  );
  const env = JSON.parse(cliOut.stdout) as {
    ok: boolean;
    data: { path: string; verdict: string; reason: string; next: string }[];
  };
  assert.equal(env.ok, true);
  const row = env.data.find((r) => r.path === wt);
  assert.ok(row !== undefined, "sealed checkout must appear in CLI inventory");
  assert.equal(row.verdict, "keep");
  assert.equal(existsSync(wt), true, "CLI inventory never deletes the checkout");
});

void test("Step 6.3 peerCap and hasMountExceptions D_seal headroom: 1,073-peer 2,500ms snapshot succeeds while >deadlineMs stalls return inspection-timeout", async (t) => {
  const { root, repo, common, head, lockDir, journalDir, cfgPath, git, witness } = makeFixture(t);
  const realGit = await testGitPath();
  assert.ok(realGit !== undefined);
  const wt = join(root, "wt-peer-cap");
  git(repo, "worktree", "add", "-b", "peer-cap-b", wt);
  const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir"));
  agedTree(wt);
  agedTree(admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(wt), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(common, wt), adminAdmissionKey(common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;
  const baseMount = "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo,
      cwd: repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 24,
      releasedAt,
      now,
      stallWitness: witness,
      forge: makePassForge(head, releasedAt, now),
      processMount: makeCleanProcMount(baseMount),
      expectedPinsByTarget: new Map([[wt, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === wt);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const basePeerBaseline = reval.peerGitBaseline;
  assert.ok(basePeerBaseline !== undefined);

  // Synthesize 1,071 prunable peer registrations alongside repo + wt (1,073 total).
  const peerCount = 1071;
  const syntheticPeers = Array.from({ length: peerCount }, (_, i) =>
    join(root, "peers", "peer-" + String(i).padStart(4, "0")),
  );
  const porcelainFile = join(root, "worktree-list-1073.bin");
  const porcelainChunks = [
    `worktree ${repo}\0HEAD ${head}\0branch refs/heads/main\0\0`,
    `worktree ${wt}\0HEAD ${head}\0branch refs/heads/peer-cap-b\0\0`,
    ...syntheticPeers.map(
      (p) =>
        `worktree ${p}\0HEAD ${head}\0detached\0prunable gitdir file points to non-existent location\0\0`,
    ),
  ];
  writeFileSync(porcelainFile, Buffer.from(porcelainChunks.join(""), "latin1"));

  const listBin = join(root, "list-1073-bin");
  mkdirSync(listBin, { mode: 0o700 });
  writeFileSync(
    join(listBin, "git"),
    `#!/bin/sh\ncase "$*" in\n  *"worktree list --porcelain -z"*) exec /bin/cat ${JSON.stringify(porcelainFile)} ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o700 },
  );

  const repoIdx = basePeerBaseline.rawPaths.findIndex((p) => p.toString("utf8") === repo);
  const wtIdx = basePeerBaseline.rawPaths.findIndex((p) => p.toString("utf8") === wt);
  assert.ok(repoIdx >= 0 && wtIdx >= 0);
  const repoEntry = basePeerBaseline.entries[repoIdx];
  const wtEntry = basePeerBaseline.entries[wtIdx];
  assert.ok(repoEntry !== undefined && wtEntry !== undefined);
  const baseline1073 = {
    rawPaths: [
      latin1PathBytes(repo),
      latin1PathBytes(wt),
      ...syntheticPeers.map((p) => latin1PathBytes(p)),
    ],
    entries: [
      repoEntry,
      wtEntry,
      ...syntheticPeers.map((): PeerGitEntry => ({ status: "missing" })),
    ],
    adminFingerprints: [
      basePeerBaseline.adminFingerprints?.[repoIdx],
      basePeerBaseline.adminFingerprints?.[wtIdx],
      ...syntheticPeers.map((): string | undefined => undefined),
    ],
  };

  const savedPath = process.env.PATH;
  process.env.PATH = listBin + ":" + (savedPath ?? "");
  try {
    // 1. 1,073-peer sealCandidate with peerGitSnapshot taking 2,500 ms succeeds (no false timeout at 2,000 ms).
    let clock = 1000;
    let observedPaths = 0;
    let observedCap = 0;
    const makePeerSnapshot =
      (simulatedMs: number) =>
      async (rawPaths: readonly Buffer[], timeoutMs: number): Promise<PeerGitEntry[]> => {
        observedPaths = rawPaths.length;
        observedCap = timeoutMs;
        if (simulatedMs > timeoutMs) {
          clock += timeoutMs;
          throw new InspectionTimeoutError("simulated peerGitSnapshot timeout");
        }
        clock += simulatedMs;
        return [...baseline1073.entries];
      };

    const ok2500 = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: 1000,
        peerGitBaseline: baseline1073,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        monotonic: () => clock,
        now,
        peerSnapshot: makePeerSnapshot(2500),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(ok2500.ok, true, ok2500.ok ? "" : ok2500.reason + ": " + ok2500.detail);
    assert.equal(observedPaths, 1073);
    assert.ok(observedCap >= 2500 && observedCap <= 5000, `unexpected peerCap=${observedCap}`);
    rmSync(ok2500.dispatchPath, { force: true });

    // 2. Stall > deadlineMs still fails closed with inspection-timeout.
    clock = 1000;
    const stalled = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: 1000,
        peerGitBaseline: baseline1073,
        releasedAt,
        admission,
        hold,
        processMount: makeCleanProcMount(baseMount),
        journalDir,
        userConfigPath: cfgPath,
        monotonic: () => clock,
        now,
        peerSnapshot: makePeerSnapshot(6000),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(stalled.ok, false);
    assert.equal(stalled.reason, "inspection-timeout");

    // 3. hasMountExceptions === true budgets sealBudgetMs with processScanBudgetMs headroom
    //    so a 3,500 ms Step 6.0b scan + 2,500 ms 1,073-peer snapshot succeeds (including when
    //    retire-run passes sealBudgetMs: defaultSealBudgetMs), while > deadlineMs still times out.
    for (const explicitBudget of [undefined, defaultSealBudgetMs] as const) {
      clock = 1000;
      let scanDeadlineSeen: number | undefined;
      const baseProvider = makeCleanProcMount(baseMount);
      const exceptionsProvider = {
        ...baseProvider,
        hasMountExceptions: true,
        scanBatchWithSnapshot: async (
          candidates: readonly {
            readonly target: string | undefined;
            readonly admin?: string | undefined;
          }[],
          allowlist?: string[],
          scanOptions?: { readonly deadlineMs?: number | undefined },
        ) => {
          scanDeadlineSeen = scanOptions?.deadlineMs;
          clock += 3500;
          return baseProvider.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
        },
      };
      const withExceptions = await withGitSelection((): Promise<SealCandidateResult> =>
        sealCandidate({
          candidateIndex: 0,
          repo,
          common,
          candidate: cand,
          pins: pinned.pins,
          baselineMountTable: parseMounts(baseMount),
          processScanObservedAt: 1000,
          peerGitBaseline: baseline1073,
          releasedAt,
          admission,
          hold,
          processMount: exceptionsProvider,
          journalDir,
          userConfigPath: cfgPath,
          ...(explicitBudget === undefined ? {} : { sealBudgetMs: explicitBudget }),
          monotonic: () => clock,
          now,
          peerSnapshot: makePeerSnapshot(2500),
          retryCommand: "R",
          recoveryCommand: "H",
          exportCommand: "E",
        }),
      );
      assert.equal(
        scanDeadlineSeen,
        1000 + defaultSealBudgetMs + defaultProcessScanBudgetMs,
        "hasMountExceptions must include defaultProcessScanBudgetMs headroom",
      );
      assert.equal(
        withExceptions.ok,
        true,
        withExceptions.ok ? "" : withExceptions.reason + ": " + withExceptions.detail,
      );
      assert.ok(observedCap >= 2500 && observedCap <= 5000);
      rmSync(withExceptions.dispatchPath, { force: true });
    }

    // 4. hasMountExceptions === true still returns inspection-timeout when total work exceeds deadlineMs.
    clock = 1000;
    const baseProvider4 = makeCleanProcMount(baseMount);
    const stalledWithExceptions = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: 1000,
        peerGitBaseline: baseline1073,
        releasedAt,
        admission,
        hold,
        processMount: {
          ...baseProvider4,
          hasMountExceptions: true,
          scanBatchWithSnapshot: async (candidates, allowlist, scanOptions) => {
            clock += defaultProcessScanBudgetMs + 500;
            return baseProvider4.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
          },
        },
        journalDir,
        userConfigPath: cfgPath,
        monotonic: () => clock,
        now,
        peerSnapshot: makePeerSnapshot(5000),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(stalledWithExceptions.ok, false);
    assert.equal(stalledWithExceptions.reason, "inspection-timeout");

    // 5. Without hasMountExceptions, sealBudgetMs is NOT inflated (3,500ms 6.0b + 2,500ms 6.3 > 5,000ms).
    clock = 1000;
    const baseProvider5 = makeCleanProcMount(baseMount);
    const noHeadroom = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 1,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: 1000,
        peerGitBaseline: baseline1073,
        releasedAt,
        admission,
        hold,
        processMount: {
          ...baseProvider5,
          hasMountExceptions: false,
          scanBatchWithSnapshot: async (candidates, allowlist, scanOptions) => {
            clock += 3500;
            return baseProvider5.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
          },
        },
        journalDir,
        userConfigPath: cfgPath,
        monotonic: () => clock,
        now,
        peerSnapshot: makePeerSnapshot(2500),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(noHeadroom.ok, false);
    assert.equal(noHeadroom.reason, "inspection-timeout");

    // 6. F1: explicit non-default tight sealBudgetMs (500ms) with hasMountExceptions: true and
    //    processScanBudgetMs: 4000 must honor 500ms verbatim (never inflate to 4,500ms).
    assert.equal(effectiveSealBudgetMs(true, 500, 4000), 500);
    assert.equal(effectiveSealBudgetMs(true, undefined, 4000), defaultSealBudgetMs + 4000);
    assert.equal(
      effectiveSealBudgetMs(true, defaultSealBudgetMs, 4000),
      defaultSealBudgetMs + 4000,
    );
    assert.equal(
      effectiveSealBudgetMs(true, undefined, undefined),
      defaultSealBudgetMs + defaultProcessScanBudgetMs,
    );
    assert.equal(
      effectiveSealBudgetMs(true, defaultSealBudgetMs, undefined),
      defaultSealBudgetMs + defaultProcessScanBudgetMs,
    );
    assert.equal(effectiveSealBudgetMs(false, undefined, 4000), defaultSealBudgetMs);
    assert.equal(effectiveSealBudgetMs(false, defaultSealBudgetMs, 4000), defaultSealBudgetMs);
    clock = 1000;
    let tightScanDeadline: number | undefined;
    const baseProvider6 = makeCleanProcMount(baseMount);
    const tightBudgetRes = await withGitSelection(() =>
      sealCandidate({
        candidateIndex: 0,
        repo,
        common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: parseMounts(baseMount),
        processScanObservedAt: 1000,
        peerGitBaseline: baseline1073,
        releasedAt,
        admission,
        hold,
        processMount: {
          ...baseProvider6,
          hasMountExceptions: true,
          scanBatchWithSnapshot: async (candidates, allowlist, scanOptions) => {
            tightScanDeadline = scanOptions?.deadlineMs;
            clock += 600;
            return baseProvider6.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
          },
        },
        journalDir,
        userConfigPath: cfgPath,
        sealBudgetMs: 500,
        processScanBudgetMs: 4000,
        monotonic: () => clock,
        now,
        peerSnapshot: makePeerSnapshot(100),
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(
      tightScanDeadline,
      1500,
      "explicit tight sealBudgetMs=500 must not be inflated by processScanBudgetMs",
    );
    assert.equal(tightBudgetRes.ok, false);
    assert.equal(tightBudgetRes.reason, "inspection-timeout");
  } finally {
    process.env.PATH = savedPath;
  }
});

void test("F2: retire-run seal timeout diagnostic reports effective seal budget (9,000ms) when hasMountExceptions is true", async (t) => {
  const { root, repo, lockDir, journalDir, git, witness } = makeFixture(t);
  const remote = join(root, "origin.git");
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  const wt = join(root, "wt-f2-diag");
  git(repo, "worktree", "add", "-q", "--detach", wt, "HEAD");
  const realWt = realpathSync(wt);
  const admin = realpathSync(git(realWt, "rev-parse", "--absolute-git-dir"));
  agedTree(realWt);
  agedTree(admin);

  const excCfgPath = join(root, "config", "worktree-exceptions.json");
  writeFileSync(
    excCfgPath,
    JSON.stringify({
      retire: "advise",
      containerMountAllowlist: [
        {
          source: "/",
          destination: "/host",
          readOnly: true,
          image: "prom/node-exporter",
          name: "/exporter",
        },
      ],
    }),
    { mode: 0o600 },
  );

  const baseMount = [
    "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
    "",
  ].join("\n");
  const expectedBudget = defaultSealBudgetMs + defaultProcessScanBudgetMs;
  const elapsedMs = expectedBudget + 500;
  let clock = 1000;

  const res = await retire(
    [
      "--repo-dir",
      repo,
      "--default-branch",
      "main",
      "--ownership",
      "none",
      "--min-idle-hours",
      "1",
      "--remote-reachability",
      "local-tracking",
      "--unknown-ignored-bytes",
      "1024",
      "--classify-command",
      "echo classify",
      "--export-command",
      "echo export",
      "--user-config",
      excCfgPath,
      "--apply",
      "--path",
      realWt,
    ],
    true,
    {
      ...retireEnvironment(),
      cwd: repo,
      platform: "linux",
      env: { ...baseEnv, AGENT_EVIDENCE_ROOT_WITHIN: root },
    },
    {
      journalDir,
      lockDir,
      stallWitness: witness,
      processMount: createLinuxProcessMountProvider({
        readMountinfo: () => baseMount,
        processSource: () => ({
          paths: [],
          complete: true,
          partial: false,
          match: () => ({ active: false, exposed: false }),
        }),
        witness,
        monotonic: () => clock,
      }),
      monotonic: () => clock,
      onSealEvent: (event) => {
        if (event === "diff:6.0a") clock += elapsedMs;
      },
    },
  );
  const row = res.rows[0];
  assert.ok(row !== undefined);
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "inspection-timeout");
  assert.equal(row.diagnostic, `timeout: step6.0-seal (${elapsedMs}ms/${expectedBudget}ms)`);
});
