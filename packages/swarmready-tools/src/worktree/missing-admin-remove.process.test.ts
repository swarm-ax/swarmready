import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, withTestGit } from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  holdId,
} from "./admission.ts";
import type { ProofPolicy } from "./export-proof.ts";
import type { Observation } from "./forge.ts";
import { removeMissingAdmin } from "./missing-admin-remove.ts";
import { verifyMissingAdmin } from "./missing-admin-verify.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { readRecoveryRecord } from "./recovery-record.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { revalidateCandidates } from "./revalidation.ts";
import { sealCandidate } from "./seal.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";

async function fixture(t: TestContext, variant = "attached") {
  const root = mkdtempSync(join(homedir(), "w8-core-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"),
    target = join(root, "linked"),
    common = join(repo, ".git"),
    outside = join(root, "outside");
  const lockDir = join(root, "locks"),
    journalDir = join(root, "journal"),
    witnessDir = join(root, "witness"),
    userConfigPath = join(root, "user.json");
  for (const dir of [repo, lockDir, journalDir, witnessDir, outside])
    mkdirSync(dir, { mode: 0o700 });
  writeFileSync(userConfigPath, JSON.stringify({ retire: "auto", autoRetireEnabled: true }), {
    mode: 0o600,
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  git(repo, "init", "-b", "main");
  mkdirSync(join(repo, "dir"));
  writeFileSync(join(repo, "dir/file"), "hello");
  writeFileSync(join(repo, "exec"), "run", { mode: 0o755 });
  writeFileSync(join(repo, ".gitignore"), "*.tmp\n.env\ncache/\n");
  writeFileSync(join(repo, ".gitattributes"), "lines text eol=crlf\n");
  writeFileSync(join(repo, "lines"), "hello\n");
  symlinkSync("dir/file", join(repo, "link"));
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "initial",
  );
  const head = git(repo, "rev-parse", "HEAD");
  const remote = join(root, "remote.git");
  git(repo, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "main");
  git(
    repo,
    "worktree",
    "add",
    ...(variant === "detached" ? ["--detach"] : ["-b", "topic"]),
    target,
  );
  const admin = git(target, "rev-parse", "--absolute-git-dir");
  const file = (name: string) => join(target, name);
  if (variant === "refs") git(target, "update-ref", "refs/worktree/keep", head);
  if (variant === "sparse") git(target, "sparse-checkout", "set", "--cone", "other");
  if (variant === "pruned") {
    mkdirSync(file("cache"));
    writeFileSync(file("cache/child"), "data");
  }
  writeFileSync(file(".env"), "private-value");
  writeFileSync(file("file.tmp"), "tmp");
  writeFileSync(join(outside, "keep"), "untouched");
  symlinkSync(outside, file("link.tmp"));
  // Force Step 6.2 off the clean stat fast path.
  writeFileSync(file("lines"), "hello\r\n");
  const pins = await captureCheckoutPins(Buffer.from(target), Buffer.from(admin));
  assert.ok(pins.ok);
  const admission = createLinuxAdmissionProvider({ lockDir });
  const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
  const acquire = () => admission.acquire(keys, "exclusive", performance.now() + 3000);
  const hold = await acquire();
  assert.ok(hold);
  t.after(() => admission.release(hold));
  const processMount = createLinuxProcessMountProvider({ processSource: () => [] });
  const now = () => Date.now() + 10000;
  const releasedAt = now() - 5000;
  const observation: Observation = {
    complete: true,
    observedAt: now(),
    expiresAt: now() + 60000,
    upstream: "present",
    pulls: [
      {
        number: 1,
        repository: "owner/repo",
        branch: "topic",
        state: "merged",
        head,
        labels: [],
        labelsComplete: true,
      },
    ],
  };
  let retained = true;
  const proof: ProofPolicy = {
    repo: "owner/repo",
    root: outside,
    now,
    neededUntil: now() + 600000,
    store: {
      findRefs: async (query) =>
        query.path === "report.tmp" && query.worktree === target && query.sha256 !== undefined
          ? [{ version: 1, repo: "owner/repo", runId: "run", path: "report", sha256: query.sha256 }]
          : [],
      verifyRef: async (ref) => ({
        ok: true,
        ref,
        bytes: 3,
        retention: {
          pins: retained ? [{ pinId: "keep", expiresAt: null }] : [],
          changeRequest: null,
          earliestPruneAt: null,
        },
      }),
    },
  };
  if (variant === "evidence") writeFileSync(file("report.tmp"), "abc");
  const reval = await revalidateCandidates({
    repo,
    cwd: repo,
    defaultBranch: "main",
    refs: [],
    patterns: [],
    ownership: "none",
    minIdleHours: 0,
    now,
    releasedAt,
    automatic: true,
    autoRetireEnabled: true,
    optOutLabels: ["save"],
    stallWitness: createLinuxStallWitness({ witnessDir }),
    proof: variant === "evidence" ? proof : undefined,
    ignored: {
      evidence: ["report.tmp"],
      disposable: ["link.tmp", "file.tmp", "cache/*"],
      copiedConfig: [".env"],
    },
    forge: { repository: "owner/repo", now, maxAgeMs: 60000, lookup: () => observation },
    trustedRemotes: new Map([["origin", remote]]),
    processMount,
    processes: () => [],
    expectedPinsByTarget: new Map([[target, pins.pins]]),
  });
  const candidate = reval.candidates.find((c) => c.target === target);
  assert.ok(candidate);
  assert.equal(candidate.decision.verdict, "pass", JSON.stringify(candidate.decision));
  assert.ok(reval.peerGitBaseline);
  const sealed = await sealCandidate({
    candidateIndex: 0,
    repo,
    common,
    candidate,
    pins: pins.pins,
    baselineMountTable: processMount.readMountSnapshot(),
    processScanObservedAt: reval.processScanObservedAt,
    peerGitBaseline: reval.peerGitBaseline,
    releasedAt,
    admission,
    hold,
    processMount,
    journalDir,
    userConfigPath,
    automatic: true,
    now,
    retryCommand: "retry",
    recoveryCommand: "repair",
    exportCommand: "export",
  });
  assert.ok(sealed.ok, JSON.stringify(sealed));
  const path = sealed.recoveryRecordPath;
  const read = readRecoveryRecord({ path });
  assert.ok(read.ok);
  assert.equal(read.record.admissionHoldId, holdId(hold));
  assert.deepEqual(Object.keys(read.record.normalizedBlobs ?? {}), ["lines"]);
  assert.equal(readFileSync(path, "utf8").includes("private-value"), false);
  const input = {
    sealed,
    candidate,
    admission,
    hold,
    processMount,
    userConfigPath,
    repairCommand: "repair",
  };
  return {
    input,
    admin,
    target,
    file,
    outside,
    repo,
    observation,
    path,
    acquire,
    revoke: () => {
      retained = false;
    },
    record: read.record,
    git,
  };
}

for (const variant of ["attached", "detached", "refs", "sparse", "pruned"]) {
  void test("WL-missing-git-admin: scoped removal " + variant, (t) =>
    withTestGit(async () => {
      const { input, admin, target, file, outside, repo, record, git } = await fixture(t, variant);
      assert.equal((await removeMissingAdmin(input)).ok, false);
      rmSync(admin, { recursive: true });
      if (variant === "refs")
        assert.deepEqual(record.checksAttested?.worktreeRefOids, [record.headOid]);
      if (variant === "pruned") {
        assert.ok(record.prunedDisposable.length);
        assert.equal((await removeMissingAdmin(input)).ok, false);
        assert.ok(existsSync(file("cache/child")));
        return;
      }
      if (variant === "sparse") {
        assert.ok(record.sparseConfig.skipWorktree.includes("dir/file"));
        mkdirSync(file("dir"));
        writeFileSync(file("dir/file"), "hello");
        assert.equal((await removeMissingAdmin(input)).ok, false);
        rmSync(file("dir"), { recursive: true });
      }
      assert.deepEqual(await removeMissingAdmin(input), { ok: true });
      assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
      assert.equal(readFileSync(join(outside, "keep"), "utf8"), "untouched");
      if (variant !== "detached") assert.equal(git(repo, "rev-parse", "topic"), record.headOid);
    }),
  );
}

void test("WL-missing-git-admin: post-recording mutations preserve the checkout", (t) =>
  withTestGit(async () => {
    const { input, admin, file, target, outside } = await fixture(t);
    rmSync(admin, { recursive: true });
    const keep = async () => {
      const result = await removeMissingAdmin(input);
      assert.deepEqual(result, { ok: false, reason: "recovery-required", next: "repair" });
      assert.ok(existsSync(file(".env")));
    };
    const clean = async () => assert.ok((await verifyMissingAdmin(input)).ok);
    await clean();
    for (const name of ["new.tmp", "extra", "dir/unexpected"]) {
      writeFileSync(file(name), "new");
      await keep();
      unlinkSync(file(name));
      mkdirSync(file(name));
      await keep();
      rmSync(file(name), { recursive: true });
    }
    for (const value of ["HELLO", "longer"]) {
      writeFileSync(file("dir/file"), value);
      await keep();
    }
    writeFileSync(file("dir/file"), "hello");
    for (const [path, mode] of [
      ["dir/file", 0o644],
      ["exec", 0o755],
    ] as const) {
      chmodSync(file(path), mode ^ 0o111);
      await keep();
      chmodSync(file(path), mode);
    }
    chmodSync(file("exec"), 0o655);
    await keep();
    chmodSync(file("exec"), 0o755);
    unlinkSync(file("link"));
    symlinkSync("exec", file("link"));
    await keep();
    unlinkSync(file("link"));
    symlinkSync("dir/file", file("link"));
    writeFileSync(file("lines"), "changed\r\n");
    await keep();
    writeFileSync(file("lines"), "hello\r\n");
    await clean();
    for (const name of ["dir/file", ".git"]) {
      const original = readFileSync(file(name));
      writeFileSync(file(name), "changed");
      await keep();
      writeFileSync(file(name), original);
      renameSync(file(name), join(outside, "saved"));
      await keep();
      symlinkSync(join(outside, "saved"), file(name));
      await keep();
      unlinkSync(file(name));
      mkdirSync(file(name));
      await keep();
      rmSync(file(name), { recursive: true });
      execFileSync("mkfifo", [file(name)]);
      await keep();
      unlinkSync(file(name));
      writeFileSync(file(name), original);
      if (name === ".git") await keep();
      renameSync(join(outside, "saved"), file(name));
    }
    await clean();
    renameSync(target, target + "-old");
    mkdirSync(target);
    writeFileSync(file(".env"), "new");
    await keep();
    rmSync(target, { recursive: true });
    renameSync(target + "-old", target);
    await clean();
    mkdirSync(file("dir/.git"));
    await keep();
    rmSync(file("dir/.git"), { recursive: true });
    for (const name of ["objects", "refs"]) mkdirSync(file("dir/" + name));
    writeFileSync(file("dir/HEAD"), "ref: refs/heads/main");
    await keep();
    for (const name of ["objects", "refs", "HEAD"])
      rmSync(file("dir/" + name), { recursive: true });
    await clean();
    writeFileSync(file("file.tmp"), "TMP");
    await keep();
  }));

void test("WL-missing-git-admin: missing, edited or redirected record, retry and lost lock", (t) =>
  withTestGit(async () => {
    const { input, admin, path, acquire, record, file } = await fixture(t);
    rmSync(admin, { recursive: true });
    const keep = async () => {
      assert.deepEqual(await removeMissingAdmin(input), {
        ok: false,
        reason: "recovery-required",
        next: "repair",
      });
      assert.ok(existsSync(file("exec")));
    };
    const raw = readFileSync(path);
    renameSync(path, path + ".saved");
    await keep();
    symlinkSync(path + ".saved", path);
    await keep();
    unlinkSync(path);
    writeFileSync(path, "{", { mode: 0o600 });
    await keep();
    for (const field of [
      "admissionHoldId",
      "checksAttested",
      "normalizedBlobs",
      "ignoredEntryMeta",
      "ignoredPolicyDigest",
    ]) {
      const legacy = JSON.stringify({ ...record, [field]: undefined }) + "\n";
      writeFileSync(path, legacy);
      assert.ok(readRecoveryRecord({ path }).ok);
      const recoveryRecordDigest = createHash("sha256").update(legacy).digest("hex");
      assert.equal(
        (await removeMissingAdmin({ ...input, sealed: { ...input.sealed, recoveryRecordDigest } }))
          .ok,
        false,
      );
      await keep();
    }
    for (const change of [
      { attemptId: "wrong" },
      { headOid: "f".repeat(40) },
      { checksAttested: { ...record.checksAttested, unlocked: false } },
      { normalizedBlobs: { lines: "0".repeat(64) } },
    ]) {
      writeFileSync(path, JSON.stringify({ ...record, ...change }) + "\n");
      await keep();
    }
    writeFileSync(path, raw);
    fs.linkSync(path, path + ".link");
    await keep();
    unlinkSync(path + ".link");
    chmodSync(path, 0o644);
    await keep();
    chmodSync(path, 0o600);
    assert.ok((await verifyMissingAdmin(input)).ok);
    await input.admission.release(input.hold);
    await keep();
    const fresh = await acquire();
    assert.ok(fresh);
    t.after(() => input.admission.release(fresh));
    assert.equal((await removeMissingAdmin({ ...input, hold: fresh })).ok, false);
    assert.ok(existsSync(file("exec")));
  }));

for (const loss of [1, 3]) {
  void test("WL-missing-git-admin: interrupted admission at verification " + loss, (t) =>
    withTestGit(async () => {
      const { input, admin, file } = await fixture(t);
      rmSync(admin, { recursive: true });
      const { admission, hold } = input;
      let checks = 0;
      const guarded = {
        ...admission,
        verifyHeld: async () => {
          if (++checks === loss) {
            const [lock] = admission.lockPaths(hold);
            assert.ok(lock !== undefined);
            unlinkSync(lock);
          }
          return admission.verifyHeld(hold);
        },
      };
      assert.equal((await removeMissingAdmin({ ...input, admission: guarded })).ok, false);
      assert.equal(checks, loss);
      assert.ok(existsSync(file(".git")));
      assert.ok(existsSync(file("dir/file")));
    }),
  );
}

void test("WL-missing-git-admin: live policy, publication, ownership and preference", (t) =>
  withTestGit(async () => {
    const { input, admin, observation, file } = await fixture(t);
    const options = input.candidate.context.options;
    rmSync(admin, { recursive: true });
    const keep = async () => {
      assert.equal((await removeMissingAdmin(input)).ok, false);
      assert.ok(existsSync(file("exec")));
    };
    const [pull] = observation.pulls;
    assert.ok(pull);
    for (const change of [
      { state: "open" as const },
      { head: "0".repeat(40) },
      { labels: ["Save"] },
      { labelsComplete: false },
    ]) {
      observation.pulls = [{ ...pull, ...change }];
      await keep();
    }
    observation.pulls = [pull];
    observation.upstream = "deleted";
    await keep();
    observation.upstream = "present";
    const forge = options.forge;
    assert.ok(forge);
    options.forge = {
      ...forge,
      lookup: () => {
        throw new Error("unavailable");
      },
    };
    await keep();
    options.forge = forge;
    options.refs.push("refs/heads/topic");
    await keep();
    options.refs.pop();
    options.ownership = undefined;
    await keep();
    const claims = input.userConfigPath + ".claims";
    options.ownership = input.userConfigPath + ".owner";
    writeFileSync(
      options.ownership,
      JSON.stringify({
        repo: pull.repository,
        requiredSources: ["plan"],
        maxAgeMs: 60000,
        file: claims,
      }),
    );
    for (const state of ["active", "unknown", "clear"]) {
      writeFileSync(
        claims,
        JSON.stringify({
          repo: pull.repository,
          complete: true,
          sources: [{ id: "plan", status: "ok" }],
          observed_at: new Date(observation.observedAt).toISOString(),
          valid_until: new Date(observation.expiresAt).toISOString(),
          claims: [
            {
              state,
              owner_ref: "fixture",
              pr: { forge: "github", repo: pull.repository, id: 1, head_sha: pull.head },
            },
          ],
        }),
      );
      if (state === "clear") assert.ok((await verifyMissingAdmin(input)).ok);
      else await keep();
    }
    options.ownership = "none";
    options.minIdleHours = 24;
    await keep();
    options.minIdleHours = 0;
    const ignored = options.ignored;
    options.ignored = { ...ignored, unknownBytes: 0 };
    await keep();
    options.ignored = { ...ignored, copiedConfig: ["file.tmp"] };
    await keep();
    options.ignored = ignored;
    assert.ok((await verifyMissingAdmin(input)).ok);
    writeFileSync(input.userConfigPath, JSON.stringify({ retire: "off" }));
    await keep();
  }));

for (const variant of ["refs", "detached"]) {
  void test("WL-missing-git-admin: " + variant + " requires fresh trusted publication", (t) =>
    withTestGit(async () => {
      const { input, admin, file } = await fixture(t, variant);
      rmSync(admin, { recursive: true });
      const options = input.candidate.context.options;
      assert.ok((await verifyMissingAdmin(input)).ok);
      options.remoteLookup = async () => Buffer.alloc(0);
      assert.equal((await removeMissingAdmin(input)).ok, false);
      options.remoteLookup = async () => {
        throw new Error("timeout");
      };
      assert.equal((await removeMissingAdmin(input)).ok, false);
      assert.ok(existsSync(file("dir/file")));
    }),
  );
}

void test("WL-missing-git-admin: process, container, nested mount, procfs and final mount drift", (t) =>
  withTestGit(async () => {
    const { input, admin, file, target } = await fixture(t);
    rmSync(admin, { recursive: true });
    const keep = async (processMount: typeof input.processMount) => {
      assert.equal((await removeMissingAdmin({ ...input, processMount })).ok, false);
      assert.ok(existsSync(file(".git")));
    };
    await keep(createLinuxProcessMountProvider({ processSource: () => [target] }));
    await keep(
      createLinuxProcessMountProvider({
        processSource: () => ({
          paths: [],
          complete: true,
          match: () => ({ active: false, exposed: true, container: true }),
        }),
      }),
    );
    const base = readFileSync("/proc/self/mountinfo", "latin1");
    for (const point of ["/proc/self/fd", "/proc/self/fdinfo", file("dir"), target]) {
      let reads = 0;
      const changed = base + "999999 1 8:1 / " + point + " rw - ext4 /dev/fixture rw\n";
      await keep(
        createLinuxProcessMountProvider({
          processSource: () => [],
          readMountinfo: () => (++reads === 5 ? changed : base),
        }),
      );
      assert.equal(reads, 5);
    }
    assert.ok((await verifyMissingAdmin(input)).ok);
  }));

void test("WL-missing-git-admin: recheck evidence by original worktree and path", (t) =>
  withTestGit(async () => {
    const { input, admin, file, revoke } = await fixture(t, "evidence");
    rmSync(admin, { recursive: true });
    assert.ok((await verifyMissingAdmin(input)).ok);
    revoke();
    assert.equal((await removeMissingAdmin(input)).ok, false);
    assert.equal(readFileSync(file("report.tmp"), "utf8"), "abc");
  }));

void test("WL-missing-git-admin: reject child device drift before unlink", (t) =>
  withTestGit(async () => {
    const { input, admin, file } = await fixture(t);
    rmSync(admin, { recursive: true });
    const original = fs.lstatSync;
    let visits = 0;
    const stat = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
      const value = original(path, options);
      if (
        typeof path === "string" &&
        path.startsWith("/proc/self/fd/") &&
        path.endsWith("/exec") &&
        ++visits === 3 &&
        value &&
        typeof value.dev === "bigint"
      ) {
        value.dev += 1n;
      }
      return value;
    });
    const unlink = t.mock.method(fs, "unlinkSync");
    syncBuiltinESMExports();
    try {
      assert.equal((await removeMissingAdmin(input)).ok, false);
      assert.equal(visits, 3);
      assert.equal(unlink.mock.callCount(), 0);
      assert.ok(existsSync(file("exec")));
    } finally {
      stat.mock.restore();
      unlink.mock.restore();
      syncBuiltinESMExports();
    }
  }));
