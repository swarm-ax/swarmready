import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { execFileSync, withTestGit, lockFixtureRoot } from "../test/worktree-process.ts";
import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
  holdId,
} from "./admission.ts";
import { containerMounts } from "./containers.ts";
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
  const root = mkdtempSync(join(lockFixtureRoot(), "w8-core-"));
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

void test("WL-missing-git-admin: live user config optOutLabels and containers block removal after sealing", (t) =>
  withTestGit(async () => {
    const { input, admin, observation, file } = await fixture(t);
    const [pull] = observation.pulls;
    assert.ok(pull);
    // Probe 1a: PR carries "hold-wip" while initial user config has optOutLabels: [].
    observation.pulls = [{ ...pull, labels: ["hold-wip"] }];
    rmSync(admin, { recursive: true });
    assert.deepEqual(await verifyMissingAdmin(input), { ok: true });

    // Adding "hold-wip" to live user config after Step 6.4 must block removal.
    writeFileSync(
      input.userConfigPath,
      JSON.stringify({ retire: "auto", autoRetireEnabled: true, optOutLabels: ["hold-wip"] }),
      { mode: 0o600 },
    );
    assert.deepEqual(await removeMissingAdmin(input), {
      ok: false,
      reason: "recovery-required",
      next: "repair",
    });
    assert.ok(existsSync(file("dir/file")));

    // Existing Step 5 optOutLabels ("save") remain enforced in union with live config.
    observation.pulls = [{ ...pull, labels: ["save"] }];
    assert.deepEqual(await removeMissingAdmin(input), {
      ok: false,
      reason: "recovery-required",
      next: "repair",
    });
    assert.ok(existsSync(file("dir/file")));

    // Probe 1b: switching containers from "none" to "default" in live user config
    // must propagate to scanBatchWithSnapshot() and block when container overlap exists.
    observation.pulls = [{ ...pull, labels: [] }];
    input.candidate.context.options.containersConfig = "none";
    writeFileSync(
      input.userConfigPath,
      JSON.stringify({ retire: "auto", autoRetireEnabled: true, containers: "none" }),
      { mode: 0o600 },
    );
    const seenContainers: (string | undefined)[] = [];
    const baseMount = input.processMount;
    const containerAwareMount: typeof baseMount = {
      ...baseMount,
      scanBatchWithSnapshot: async (candidates, allowlist, scanOptions) => {
        seenContainers.push(scanOptions?.containersConfig);
        const res = await baseMount.scanBatchWithSnapshot(candidates, allowlist, scanOptions);
        if (scanOptions?.containersConfig !== "none") {
          return {
            ...res,
            view: {
              paths: [],
              complete: true,
              partial: false,
              match: () => ({ active: false, exposed: true, container: true }),
            },
          };
        }
        return res;
      },
    };
    assert.deepEqual(await verifyMissingAdmin({ ...input, processMount: containerAwareMount }), {
      ok: true,
    });
    assert.equal(seenContainers.at(-1), "none");

    writeFileSync(
      input.userConfigPath,
      JSON.stringify({ retire: "auto", autoRetireEnabled: true, containers: "default" }),
      { mode: 0o600 },
    );
    assert.deepEqual(await removeMissingAdmin({ ...input, processMount: containerAwareMount }), {
      ok: false,
      reason: "recovery-required",
      next: "repair",
    });
    assert.equal(seenContainers.at(-1), "default");
    assert.ok(existsSync(file("dir/file")));
  }));

void test("WL-missing-git-admin: unremovable parent directory fails in preflight with zero files deleted", (t) =>
  withTestGit(async () => {
    const { input, admin, target, file } = await fixture(t);
    rmSync(admin, { recursive: true });
    const parent = dirname(target);
    chmodSync(parent, 0o555);
    try {
      const result = await removeMissingAdmin(input);
      assert.deepEqual(result, { ok: false, reason: "recovery-required", next: "repair" });
      for (const name of [".git", "dir/file", "exec", ".env", "file.tmp", "lines", "link"]) {
        assert.notEqual(
          lstatSync(file(name), { throwIfNoEntry: false }),
          undefined,
          "preflight Keep must delete zero files: " + name,
        );
      }
    } finally {
      chmodSync(parent, 0o700);
    }
  }));

void test("WL-missing-git-admin: sticky subdirectory foreign child and sticky parent ownership checks", (t) =>
  withTestGit(async () => {
    const { input, admin, file, target } = await fixture(t);
    rmSync(admin, { recursive: true });
    // Sticky subdir owned by euid with euid-owned child passes.
    chmodSync(file("dir"), 0o1755);
    assert.deepEqual(await verifyMissingAdmin(input), { ok: true });

    // Sticky subdir containing a foreign-owned child fails closed in preflight with zero unlinks.
    const origLstat = fs.lstatSync;
    const statMock = t.mock.method(
      fs,
      "lstatSync",
      (path: fs.PathLike, options?: fs.StatOptions) => {
        const value = origLstat(path, options);
        if (
          typeof path === "string" &&
          path.startsWith("/proc/self/fd/") &&
          path.endsWith("/file") &&
          value &&
          typeof value.uid === "bigint"
        ) {
          value.uid += 1n;
        }
        return value;
      },
    );
    const unlinkMock = t.mock.method(fs, "unlinkSync");
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await removeMissingAdmin(input), {
        ok: false,
        reason: "recovery-required",
        next: "repair",
      });
      assert.equal(unlinkMock.mock.callCount(), 0);
      assert.ok(existsSync(file("dir/file")));
    } finally {
      statMock.mock.restore();
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }

    // Sticky parent checks via fstatSync on parentFd: root sticky 0o1777 allowed;
    // root sticky 0o1755 and non-root foreign sticky 0o1777 rejected.
    const parentIno = lstatSync(dirname(target), { bigint: true }).ino;
    const origFstat = fs.fstatSync;
    for (const [label, uid, mode, expected] of [
      ["root sticky 0o1777", 0n, 0o041777n, true],
      ["root sticky 0o1755", 0n, 0o041755n, false],
      ["foreign sticky 0o1777", BigInt((process.geteuid?.() ?? 1000) + 1), 0o041777n, false],
    ] as const) {
      const fstatMock = t.mock.method(fs, "fstatSync", (fd: number, options?: fs.StatOptions) => {
        const value = origFstat(fd, options);
        if (typeof value.ino === "bigint" && value.ino === parentIno) {
          value.uid = uid;
          value.mode = mode;
        }
        return value;
      });
      syncBuiltinESMExports();
      try {
        assert.equal((await verifyMissingAdmin(input)).ok, expected, label);
      } finally {
        fstatMock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  }));

void test("WL-missing-git-admin: mid-removal failure returns remove-failed (P2-22)", (t) =>
  withTestGit(async () => {
    const { input, admin, target } = await fixture(t);
    rmSync(admin, { recursive: true });
    const origUnlink = fs.unlinkSync;
    let calls = 0;
    const unlinkMock = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
      if (++calls === 2) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return origUnlink(path);
    });
    syncBuiltinESMExports();
    try {
      const result = await removeMissingAdmin(input);
      assert.deepEqual(result, { ok: false, reason: "remove-failed", next: "repair" });
      assert.equal(calls, 2);
      assert.ok(existsSync(target));
    } finally {
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
  }));

void test("WL-missing-git-admin: Step 6.4 fails closed on unreadable or non-regular loose worktree refs", (t) =>
  withTestGit(async () => {
    const root = mkdtempSync(join(lockFixtureRoot(), "w8-b3-refs-"));
    const restoreDirs: string[] = [];
    t.after(() => {
      for (const dir of restoreDirs) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // Ignore cleanup errors.
        }
      }
      rmSync(root, { recursive: true, force: true });
    });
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
    writeFileSync(join(outside, "keep"), "untouched");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      })
        .toString()
        .trim();
    git(repo, "init", "-b", "main");
    writeFileSync(join(repo, "file.txt"), "hello\n");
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
    git(repo, "worktree", "add", "-b", "topic", target);
    const admin = git(target, "rev-parse", "--absolute-git-dir");
    const pins = await captureCheckoutPins(Buffer.from(target), Buffer.from(admin));
    assert.ok(pins.ok);
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 3000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));
    const processMount = createLinuxProcessMountProvider({ processSource: () => [] });
    const now = () => Date.now() + 10_000;
    const releasedAt = now() - 5000;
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
      stallWitness: createLinuxStallWitness({ witnessDir }),
      forge: {
        repository: "owner/repo",
        now,
        maxAgeMs: 60_000,
        lookup: () => ({
          complete: true,
          observedAt: now(),
          expiresAt: now() + 60_000,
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
        }),
      },
      trustedRemotes: new Map([["origin", remote]]),
      processMount,
      processes: () => [],
      expectedPinsByTarget: new Map([[target, pins.pins]]),
    });
    const candidate = reval.candidates.find((c) => c.target === target);
    assert.ok(candidate && candidate.decision.verdict === "pass");
    assert.ok(reval.peerGitBaseline);

    // Create an unpublished commit ref under admin/refs/worktree/sub/wip and make sub unreadable (0o000).
    const unpublished = git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=fixture@localhost",
      "commit-tree",
      git(repo, "rev-parse", "HEAD^{tree}"),
      "-p",
      head,
      "-m",
      "unpublished",
    );
    const refSub = join(admin, "refs", "worktree", "sub");
    mkdirSync(refSub, { recursive: true, mode: 0o700 });
    restoreDirs.push(refSub);
    writeFileSync(join(refSub, "wip"), unpublished + "\n");
    chmodSync(refSub, 0o000);

    const sealedUnreadable = await sealCandidate({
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
    assert.equal(
      sealedUnreadable.ok,
      false,
      "unreadable refs/worktree/sub must fail sealCandidate",
    );
    assert.equal(sealedUnreadable.reason, "inspection-incomplete");

    // Restore permissions and verify a symlink under refs/worktree/ also fails closed.
    chmodSync(refSub, 0o700);
    unlinkSync(join(refSub, "wip"));
    symlinkSync(join(outside, "keep"), join(refSub, "wip"));
    const sealedSymlink = await sealCandidate({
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
    assert.equal(sealedSymlink.ok, false, "symlink under refs/worktree must fail sealCandidate");
    assert.equal(sealedSymlink.reason, "inspection-incomplete");
  }));

void test("WL-missing-git-admin: hardlinked tracked file, ignored file, and .git are rejected", (t) =>
  withTestGit(async () => {
    const { input, admin, file, outside } = await fixture(t);
    rmSync(admin, { recursive: true });
    assert.deepEqual(await verifyMissingAdmin(input), { ok: true });

    for (const name of ["dir/file", ".git"]) {
      const hard = join(outside, "hard-" + name.replace("/", "-"));
      linkSync(file(name), hard);
      try {
        assert.deepEqual(
          await verifyMissingAdmin(input),
          { ok: false, reason: "recovery-required", next: "repair" },
          "verifyMissingAdmin must reject hardlinked " + name,
        );
        assert.deepEqual(
          await removeMissingAdmin(input),
          { ok: false, reason: "recovery-required", next: "repair" },
          "removeMissingAdmin must reject hardlinked " + name,
        );
        assert.ok(existsSync(file(name)));
        assert.ok(existsSync(file("exec")));
      } finally {
        unlinkSync(hard);
      }
      assert.deepEqual(await verifyMissingAdmin(input), { ok: true });
    }

    // Hardlinking an ignored regular file (.env) is also rejected (and mutates ctimeNs).
    const hardEnv = join(outside, "hard-env");
    linkSync(file(".env"), hardEnv);
    try {
      assert.deepEqual(await verifyMissingAdmin(input), {
        ok: false,
        reason: "recovery-required",
        next: "repair",
      });
    } finally {
      unlinkSync(hardEnv);
    }

    // Late hardlink appearing immediately before unlinkSync must refuse to unlink the file.
    const fresh = await fixture(t);
    rmSync(fresh.admin, { recursive: true });
    const origLstat = fs.lstatSync;
    const origUnlink = fs.unlinkSync;
    let execVisits = 0;
    const unlinked: string[] = [];
    const statMock = t.mock.method(
      fs,
      "lstatSync",
      (path: fs.PathLike, options?: fs.StatOptions) => {
        const value = origLstat(path, options);
        if (
          typeof path === "string" &&
          path.startsWith("/proc/self/fd/") &&
          path.endsWith("/exec") &&
          ++execVisits === 5 &&
          value &&
          typeof value.nlink === "bigint"
        ) {
          value.nlink = 2n;
        }
        return value;
      },
    );
    const unlinkMock = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
      unlinked.push(String(path));
      return origUnlink(path);
    });
    syncBuiltinESMExports();
    try {
      const result = await removeMissingAdmin(fresh.input);
      assert.deepEqual(result, { ok: false, reason: "remove-failed", next: "repair" });
      assert.equal(execVisits, 5);
      assert.equal(
        unlinked.some((p) => p.endsWith("/exec")),
        false,
        "must not unlink file whose nlink became 2 immediately before unlinkSync",
      );
      assert.ok(existsSync(fresh.file("exec")));
    } finally {
      statMock.mock.restore();
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
  }));

void test("WL-missing-git-admin: repairCommand is sanitized and falls back on blank or userinfo", (t) =>
  withTestGit(async () => {
    const { input } = await fixture(t);
    // Keep admin intact so verifyMissingAdmin fails closed immediately and emits next.
    const cases: readonly [string, string][] = [
      ["fix\n\u001b[31mINJECTED\u001b[0m", "fix INJECTED"],
      ["   \n\t\u001b[31m\u001b[0m  ", "swarmready help worktree"],
      ["", "swarmready help worktree"],
      ["git fetch https://user:secret@localhost/repo", "swarmready help worktree"],
      ["git fetch https://user\u001b[31m:secret@localhost/repo", "swarmready help worktree"],
    ];
    for (const [repairCommand, expectedNext] of cases) {
      const result = await verifyMissingAdmin({ ...input, repairCommand });
      assert.deepEqual(result, {
        ok: false,
        reason: "recovery-required",
        next: expectedNext,
      });
    }
  }));

void test("WL-missing-git-admin: idle CRLF checkout on stat fast path populates normalizedBlobs and retires", (t) =>
  withTestGit(async () => {
    const root = mkdtempSync(join(lockFixtureRoot(), "w8-f2-crlf-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, "repo"),
      target = join(root, "linked"),
      common = join(repo, ".git");
    const lockDir = join(root, "locks"),
      journalDir = join(root, "journal"),
      witnessDir = join(root, "witness"),
      userConfigPath = join(root, "user.json");
    for (const dir of [repo, lockDir, journalDir, witnessDir]) mkdirSync(dir, { mode: 0o700 });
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
    writeFileSync(join(repo, ".gitattributes"), "lines text eol=crlf\n");
    writeFileSync(join(repo, "lines"), "hello\n");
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
    git(repo, "worktree", "add", "-b", "topic", target);
    const admin = git(target, "rev-parse", "--absolute-git-dir");
    const linesPath = join(target, "lines");
    // Verify checkout materialized CRLF without rewriting lines.
    assert.equal(readFileSync(linesPath, "utf8"), "hello\r\n");
    // Make lines strictly older than admin/index while keeping its stat matching the Git index.
    const indexPath = join(admin, "index");
    const linesSt = lstatSync(linesPath);
    const future = new Date(Math.max(Date.now(), linesSt.mtimeMs) + 10_000);
    utimesSync(indexPath, future, future);
    assert.ok(lstatSync(linesPath).mtimeMs < lstatSync(indexPath).mtimeMs);

    const pins = await captureCheckoutPins(Buffer.from(target), Buffer.from(admin));
    assert.ok(pins.ok);
    const admission = createLinuxAdmissionProvider({ lockDir });
    const hold = await admission.acquire(
      [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)],
      "exclusive",
      performance.now() + 3000,
    );
    assert.ok(hold);
    t.after(() => admission.release(hold));
    const processMount = createLinuxProcessMountProvider({ processSource: () => [] });
    const now = () => Date.now() + 30_000;
    const releasedAt = now() - 5000;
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
      stallWitness: createLinuxStallWitness({ witnessDir }),
      forge: {
        repository: "owner/repo",
        now,
        maxAgeMs: 60_000,
        lookup: () => ({
          complete: true,
          observedAt: now(),
          expiresAt: now() + 60_000,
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
        }),
      },
      processMount,
      processes: () => [],
      expectedPinsByTarget: new Map([[target, pins.pins]]),
    });
    const candidate = reval.candidates.find((c) => c.target === target);
    assert.ok(candidate && candidate.decision.verdict === "pass");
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
    const read = readRecoveryRecord({ path: sealed.recoveryRecordPath });
    assert.ok(read.ok);
    assert.equal(
      read.record.normalizedBlobs?.lines,
      createHash("sha256").update("hello\r\n").digest("hex"),
    );

    rmSync(admin, { recursive: true });
    assert.deepEqual(
      await removeMissingAdmin({
        sealed,
        candidate,
        admission,
        hold,
        processMount,
        userConfigPath,
        repairCommand: "repair",
      }),
      { ok: true },
    );
    assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
  }));

void test("WL-missing-git-admin: monotonic deadline expiry fails closed in liveContext and removal", (t) =>
  withTestGit(async () => {
    const { input, admin, file, observation } = await fixture(t);
    rmSync(admin, { recursive: true });
    let clockMs = 1000;
    const options = input.candidate.context.options;
    const origForge = options.forge;
    assert.ok(origForge);
    options.monotonic = () => clockMs;
    options.forge = {
      ...origForge,
      lookup: () => {
        clockMs += 10_000;
        return observation;
      },
    };
    const result = await removeMissingAdmin(input);
    assert.deepEqual(result, { ok: false, reason: "recovery-required", next: "repair" });
    assert.ok(existsSync(file("dir/file")));

    // Commit deadline expiring during removal stops deletion and returns remove-failed.
    options.forge = origForge;
    let commitClock = 1000;
    const origUnlink = fs.unlinkSync;
    const unlinkMock = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
      commitClock += 5000;
      return origUnlink(path);
    });
    syncBuiltinESMExports();
    try {
      const removeRes = await removeMissingAdmin({
        ...input,
        monotonic: () => commitClock,
        verifyBudgetMs: 1000,
        commitBudgetMs: 2000,
      });
      assert.deepEqual(removeRes, { ok: false, reason: "remove-failed", next: "repair" });
      assert.equal(unlinkMock.mock.callCount(), 1);
      assert.ok(existsSync(input.sealed.payload.canonicalTarget));
    } finally {
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
  }));

void test("WL-missing-git-admin: writable bind on final scan preserves checkout and repair command", (t) =>
  withTestGit(async () => {
    const { input, admin, file } = await fixture(t);
    rmSync(admin, { recursive: true });
    const socket = join(dirname(input.userConfigPath), "runtime.sock");
    let scans = 0;
    const server = createServer((req, res) =>
      res.end(
        JSON.stringify(
          req.url === "/containers/json"
            ? [{ Id: "c1", Names: ["/metrics"], Image: "https://token@localhost/img:v1" }]
            : { Mounts: [{ Type: "bind", Source: "/", Destination: "/host", RW: ++scans > 1 }] },
        ),
      ),
    );
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    t.after(() => server.close());
    const processMount: typeof input.processMount = {
      ...input.processMount,
      hasMountExceptions: true,
      async scanBatchWithSnapshot(candidates, allow, options) {
        const scan = await input.processMount.scanBatchWithSnapshot(candidates, allow, options);
        const mounts = await containerMounts([socket], undefined, [
          { source: "/", destination: "/host", name: "metrics", readOnly: true },
        ]);
        return {
          ...scan,
          view: {
            paths: [],
            complete: true,
            partial: false,
            match: (path) => ({
              active: false,
              exposed: mounts(path),
              container: mounts(path),
              containerMounts: mounts.matches([path]),
            }),
          },
        };
      },
    };
    const result = await removeMissingAdmin({ ...input, processMount });
    assert.equal(scans, 2);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "recovery-required");
    assert.match(result.next, /^repair # .*c1.*\[redacted\].*"rw"/u);
    assert.doesNotMatch(result.next, /token/u);
    assert.ok(existsSync(file("dir/file")));
  }));
