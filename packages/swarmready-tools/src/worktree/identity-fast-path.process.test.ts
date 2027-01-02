import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { shellQuote } from "../shared/output.ts";
import { ageTree, first, idleProcessMount, makeFixture } from "../test/retire-e2e-fixture.ts";
import {
  execFileSync,
  lockFixtureRoot,
  testGitPath,
  withTestGit,
} from "../test/worktree-process.ts";
import { adminAdmissionKey, createLinuxAdmissionProvider, pathAdmissionKey } from "./admission.ts";
import { evaluateEligibility } from "./eligibility.ts";
import { emptyOptions } from "./gate.ts";
import { gitProgram, withGitSelection } from "./git-program.ts";
import { peerGitSnapshot } from "./git.ts";
import {
  capturePeerAdminFingerprint,
  classifyAll,
  lookupIdentities,
  parseBatch,
  resolveIdentities,
  type Lookup,
} from "./identity-batch.ts";
import { inventory } from "./inventory.ts";
import { latin1PathBytes, utf8PathBytes } from "./journal.ts";
import { createLinuxProcessMountProvider } from "./process-mount.ts";
import { captureCheckoutPins } from "./recovery.ts";
import { registrations, type Registration } from "./registrations.ts";
import { retire } from "./retire.ts";
import { revalidateCandidates } from "./revalidation.ts";
import { sealCandidate } from "./seal.ts";
import { createLinuxStallWitness } from "./stall-witness.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function runGit(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function makeGitCounterBin(
  root: string,
  realGit: string,
  logPath: string,
): { readonly binDir: string; readonly readLog: () => string[] } {
  const binDir = join(root, "git-counter-bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(binDir, "git"),
    [
      "#!/bin/sh",
      'printf "%s\\t%s\\n" "$PWD" "$*" >> ' + shellQuote(logPath),
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return {
    binDir,
    readLog: () =>
      existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [],
  };
}

function withPathPrefix<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = prefix + ":" + (saved ?? "/usr/bin:/bin");
  return fn().finally(() => {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  });
}

void test("fast peer-health worker matches full git rev-parse with 0 diffs across matrix and skips git on healthy peers", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");

  const runMatrixCase = async (
    name: string,
    setup: (ctx: {
      root: string;
      repo: string;
      common: string;
      target: string;
      peers: string[];
    }) => {
      extraEntries?: Registration[];
      expectFastSkipOnPeers?: boolean;
      expectSelectedOnlyGit?: boolean;
      cleanup?: () => void;
    } | void,
  ) => {
    await t.test(name, async (st) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "id-fast-matrix-")));
      st.after(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      runGit(root, "init", "-q", "-b", "main", repo);
      runGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const target = join(root, "wt-target");
      runGit(repo, "worktree", "add", "-q", "--detach", target);
      const peers: string[] = [];
      for (let i = 0; i < 4; i++) {
        const wt = join(root, "wt-peer-" + i);
        if (i % 2 === 0) runGit(repo, "worktree", "add", "-q", "--detach", wt);
        else runGit(repo, "worktree", "add", "-q", "-b", "branch/peer-" + i, wt);
        peers.push(wt);
      }
      const common = realpathSync(join(repo, ".git"));
      const cfg = setup({ root, repo, common, target, peers }) ?? {};
      if (cfg.cleanup !== undefined) st.after(cfg.cleanup);

      const entries = [
        ...registrations(runGit(repo, "worktree", "list", "--porcelain", "-z")),
        ...(cfg.extraEntries ?? []),
      ];
      const targetIdx = entries.findIndex((e) => e.pathValid && e.path === target);
      assert.ok(targetIdx >= 0, "target registration must exist");
      const selectedIndices = new Set<number>([targetIdx]);

      const logPath = join(root, "git.log");
      const { binDir, readLog } = makeGitCounterBin(root, realGit, logPath);

      await withPathPrefix(binDir, () =>
        withGitSelection(async () => {
          const program = gitProgram() ?? null;
          assert.ok(program !== null);
          const lookup = (data: string[]) => lookupIdentities(data, program);

          // 1. Full git rev-parse baseline (all entries selected).
          const full = await resolveIdentities(
            entries,
            common,
            "git -C " + shellQuote(repo),
            lookup,
          );
          const fullRevParses = readLog().filter((line) =>
            line.includes("rev-parse --absolute-git-dir"),
          );
          rmSync(logPath, { force: true });

          // 2. Fast peer-health pass with only `target` selected + inline peerGit capture.
          const fast = await resolveIdentities(
            entries,
            common,
            "git -C " + shellQuote(repo),
            lookup,
            { selectedIndices, capturePeerGit: true },
          );
          const fastRevParses = readLog().filter((line) =>
            line.includes("rev-parse --absolute-git-dir"),
          );

          // Exact parity: 0 differences in targets, shared, and identities!
          assert.deepEqual(fast.targets, full.targets, name + ": targets mismatch");
          assert.deepEqual(fast.shared, full.shared, name + ": shared mismatch");
          assert.deepEqual(fast.identities, full.identities, name + ": identities mismatch");

          // Verify native writeIdentityBatch produces byte-identical SR1 output!
          if (!entries.some((e) => !e.pathValid)) {
            const hex = (v: string) => Buffer.from(v, "latin1").toString("hex");
            const data = [
              hex(common),
              "peer-git",
              ...entries.map((e, i) => (selectedIndices.has(i) ? hex(e.raw) : "p:" + hex(e.raw))),
            ];
            const nodeTransport = await lookupIdentities(data, program);
            const nativeOut = execFileSync(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                "const { writeNativeIdentity } = await import(process.argv[1]); writeNativeIdentity(process.argv.slice(2));",
                new URL("./git.ts", import.meta.url).href,
                hex(join(binDir, "git")),
                ...data,
              ],
              { timeout: 10000 },
            );
            assert.equal(
              nativeOut.toString("latin1"),
              nodeTransport.stdout.toString("latin1"),
              name + ": native writeIdentityBatch must match Node worker output byte-for-byte",
            );
          }

          // When full succeeded, verify inline peerGitEntries matches peerGitSnapshot byte-for-byte.
          if (fast.peerGitEntries !== undefined) {
            const rawPaths = entries.map((e) => latin1PathBytes(e.raw));
            const snap = await peerGitSnapshot(rawPaths);
            assert.deepEqual(fast.peerGitEntries, snap, name + ": inline peerGitEntries mismatch");
          }

          if (cfg.expectFastSkipOnPeers === true) {
            // Selected target + primary (.git dir) = 2 rev-parse calls, NOT 6!
            assert.ok(
              fastRevParses.length < fullRevParses.length,
              `expected fewer rev-parse calls: fast=${fastRevParses.length} full=${fullRevParses.length}`,
            );
            assert.ok(
              fastRevParses.some((line) => line.startsWith(target + "\t")),
              "selected target must always run git rev-parse",
            );
            for (const peer of peers) {
              assert.equal(
                fastRevParses.some((line) => line.startsWith(peer + "\t")),
                false,
                "healthy non-selected peer must skip git rev-parse: " + peer,
              );
            }
          }
        }),
      );
    });
  };

  await runMatrixCase("healthy linked peers (branch + detached)", () => ({
    expectFastSkipOnPeers: true,
  }));

  await runMatrixCase(
    "healthy linked peers with repositoryformatversion=0 and extensions.worktreeConfig=true",
    ({ common }) => {
      const cfgPath = join(common, "config");
      writeFileSync(
        cfgPath,
        readFileSync(cfgPath, "utf8") + "\n[extensions]\n\tworktreeConfig = true\n",
      );
      return { expectFastSkipOnPeers: true };
    },
  );

  await runMatrixCase("symlinked peer .git file", ({ peers }) => {
    const p0 = peers[0] as string;
    const p1 = peers[1] as string;
    rmSync(join(p0, ".git"));
    symlinkSync(join(p1, ".git"), join(p0, ".git"));
  });

  await runMatrixCase("symlinked peer checkout directory (sharedTarget)", ({ root, peers }) => {
    const p0 = peers[0] as string;
    const alias = join(root, "wt-alias");
    symlinkSync(p0, alias);
    return {
      extraEntries: [
        {
          id: alias,
          path: alias,
          raw: alias,
          branch: null,
          head: "",
          primary: false,
          pathValid: true,
          valid: true,
          locked: false,
          prunable: false,
        },
      ],
    };
  });

  await runMatrixCase("broken .git file (empty)", ({ peers }) => {
    writeFileSync(join(peers[0] as string, ".git"), "");
  });

  await runMatrixCase("broken .git file (uppercase prefix)", ({ peers, common }) => {
    writeFileSync(
      join(peers[0] as string, ".git"),
      "GITDIR: " + join(common, "worktrees", "wt-peer-0") + "\n",
    );
  });

  await runMatrixCase("NUL byte in peer .git", ({ peers, common }) => {
    const admin = join(common, "worktrees", "wt-peer-0");
    writeFileSync(join(peers[0] as string, ".git"), "gitdir: " + admin + "\0extra\n");
  });

  await runMatrixCase("CRLF in peer .git", ({ peers, common }) => {
    const admin = join(common, "worktrees", "wt-peer-0");
    writeFileSync(join(peers[0] as string, ".git"), "gitdir: " + admin + "\r\n");
  });

  await runMatrixCase("colliding admin_dir (peer points to target admin)", ({ peers, common }) => {
    const targetAdmin = join(common, "worktrees", "wt-target");
    writeFileSync(join(peers[0] as string, ".git"), "gitdir: " + targetAdmin + "\n");
  });

  await runMatrixCase("colliding admin_dir (peer0 points to peer1 admin)", ({ peers, common }) => {
    const p1Admin = join(common, "worktrees", "wt-peer-1");
    writeFileSync(join(peers[0] as string, ".git"), "gitdir: " + p1Admin + "\n");
  });

  await runMatrixCase("hardlinked .git between two peers", ({ peers }) => {
    const p0Git = join(peers[0] as string, ".git");
    const p1Git = join(peers[1] as string, ".git");
    rmSync(p1Git);
    linkSync(p0Git, p1Git);
  });

  await runMatrixCase("malformed HEAD in peer admin", ({ common }) => {
    writeFileSync(join(common, "worktrees", "wt-peer-0", "HEAD"), "not-a-valid-head\n");
  });

  await runMatrixCase("symlinked HEAD in peer admin", ({ root, common }) => {
    const head = join(common, "worktrees", "wt-peer-0", "HEAD");
    const saved = readFileSync(head);
    const ext = join(root, "ext-head");
    writeFileSync(ext, saved);
    rmSync(head);
    symlinkSync(ext, head);
  });

  await runMatrixCase("missing commondir in peer admin", ({ common }) => {
    rmSync(join(common, "worktrees", "wt-peer-0", "commondir"));
  });

  await runMatrixCase("wrong commondir in peer admin", ({ root, common }) => {
    const other = join(root, "other-common");
    mkdirSync(other);
    writeFileSync(join(common, "worktrees", "wt-peer-0", "commondir"), other + "\n");
  });

  await runMatrixCase("missing gitdir back-pointer in peer admin", ({ common }) => {
    rmSync(join(common, "worktrees", "wt-peer-0", "gitdir"));
  });

  await runMatrixCase("wrong gitdir back-pointer in peer admin", ({ peers, common }) => {
    writeFileSync(
      join(common, "worktrees", "wt-peer-0", "gitdir"),
      join(peers[1] as string, ".git") + "\n",
    );
  });

  await runMatrixCase("valid config.worktree escalates cleanly", ({ common }) => {
    writeFileSync(
      join(common, "worktrees", "wt-peer-0", "config.worktree"),
      "[core]\n\tbare = false\n",
    );
  });

  await runMatrixCase("corrupt config.worktree escalates and matches git", ({ common }) => {
    runGit(join(common, ".."), "config", "extensions.worktreeConfig", "true");
    writeFileSync(join(common, "worktrees", "wt-peer-0", "config.worktree"), "[broken\n");
  });

  await runMatrixCase("nested repository inside peer checkout", ({ peers }) => {
    const nested = join(peers[0] as string, "sub-repo");
    runGit(peers[0] as string, "init", "-q", "-b", "main", nested);
  });

  await runMatrixCase("missing peer .git (ABSENT DOT)", ({ peers }) => {
    rmSync(join(peers[0] as string, ".git"));
  });

  await runMatrixCase("deleted peer directory (ABSENT ROOT)", ({ peers }) => {
    rmSync(peers[0] as string, { recursive: true, force: true });
  });

  if (process.getuid?.() !== 0) {
    await runMatrixCase("unreadable peer .git", ({ peers }) => {
      const dot = join(peers[0] as string, ".git");
      chmodSync(dot, 0o000);
      return {
        cleanup: () => {
          try {
            chmodSync(dot, 0o600);
          } catch {
            // Cleanup is best-effort if already removed.
          }
        },
      };
    });
  }
});

void test("fast peer-health worker escalates cleanly on real reftable repository with 0 diffs", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "id-fast-reftable-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  runGit(root, "init", "-q", "--ref-format=reftable", "-b", "main", repo);
  runGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const target = join(root, "wt-target");
  const peer = join(root, "wt-peer");
  runGit(repo, "worktree", "add", "-q", "--detach", target);
  runGit(repo, "worktree", "add", "-q", "-b", "rt-peer", peer);
  const common = realpathSync(join(repo, ".git"));
  const entries = registrations(runGit(repo, "worktree", "list", "--porcelain", "-z"));
  const targetIdx = entries.findIndex((e) => e.pathValid && e.path === target);
  assert.ok(targetIdx >= 0);

  const logPath = join(root, "git.log");
  const { binDir, readLog } = makeGitCounterBin(root, realGit, logPath);
  await withPathPrefix(binDir, () =>
    withGitSelection(async () => {
      const program = gitProgram() ?? null;
      assert.ok(program !== null);
      const lookup = (data: string[]) => lookupIdentities(data, program);
      const full = await resolveIdentities(entries, common, "git -C " + shellQuote(repo), lookup);
      rmSync(logPath, { force: true });
      const fast = await resolveIdentities(entries, common, "git -C " + shellQuote(repo), lookup, {
        selectedIndices: new Set<number>([targetIdx]),
        capturePeerGit: true,
      });
      assert.deepEqual(fast.targets, full.targets);
      assert.deepEqual(fast.shared, full.shared);
      assert.deepEqual(fast.identities, full.identities);
      const revParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
      assert.ok(
        revParses.some((line) => line.startsWith(peer + "\t")),
        "reftable peer must escalate to git rev-parse",
      );
    }),
  );
});

void test("RAM guard short-circuits non-UTF-8 registration at index 0 with zero worker spawns", async () => {
  let calls = 0;
  const badEntries: Registration[] = [
    {
      id: "bytes:2fff",
      path: "bytes:2fff",
      raw: "/\xff",
      branch: null,
      head: "",
      primary: false,
      pathValid: false,
      valid: false,
      locked: false,
      prunable: false,
    },
    {
      id: "/w/ok",
      path: "/w/ok",
      raw: "/w/ok",
      branch: null,
      head: "",
      primary: false,
      pathValid: true,
      valid: true,
      locked: false,
      prunable: false,
    },
  ];
  const res = await resolveIdentities(badEntries, "/r/.git", "git -C /r", () => {
    calls++;
    throw new Error("worker should not be spawned");
  });
  assert.equal(calls, 0);
  assert.deepEqual(res.targets, [undefined, undefined]);
  assert.equal(res.identities[0]?.candidate, undefined);
  assert.equal(res.identities[0]?.next, "git -C /r worktree list --porcelain -z | od -An -tx1");
  assert.equal(res.identities[1]?.candidate, undefined);
  assert.equal(res.identities[1]?.next, "git -C /r worktree list --porcelain -z | od -An -tx1");
});

void test("inventory --path and retire --path skip git rev-parse for healthy peers and preserve WL invariants", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fx = makeFixture(t);
  const peers: string[] = [];
  for (let i = 0; i < 12; i++) {
    const { target } = fx.addDetached("wt-peer-" + i);
    peers.push(target);
  }
  const { target: selected } = fx.addDetached("wt-selected");
  const logPath = join(fx.root, "scoped-git.log");
  const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);

  await withPathPrefix(binDir, async () => {
    // 1. inventory --path <1>: only selected + primary run rev-parse --absolute-git-dir (not the 12 peers).
    const invRows = await inventory({
      repo: fx.repo,
      cwd: fx.repo,
      inventoryPath: selected,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      remoteReachability: "local-tracking",
      processes: () => ({ paths: [], complete: true, partial: false }),
    });
    assert.equal(invRows.length, 1);
    assert.equal(invRows[0]?.path, selected);
    const invRevParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
    assert.ok(invRevParses.some((line) => line.startsWith(selected + "\t")));
    for (const peer of peers) {
      assert.equal(
        invRevParses.some((line) => line.startsWith(peer + "\t")),
        false,
        "inventory --path must not spawn git rev-parse for healthy peer " + peer,
      );
    }

    // 2. retire --apply --path <1>: Steps 1, 3, and 5 never spawn git rev-parse on healthy peers.
    rmSync(logPath, { force: true });
    const flags = fx.baseFlags([
      "--apply",
      "--path",
      selected,
      "--remote-reachability",
      "local-tracking",
    ]);
    const trustedIdx = flags.indexOf("--trusted-remote");
    if (trustedIdx >= 0) flags.splice(trustedIdx, 2);
    const retireRes = await retire(flags, true, fx.env, fx.baseOverrides());
    assert.equal(retireRes.rows.length, 1);
    assert.equal(first(retireRes.rows).verdict, "retired");
    assert.equal(existsSync(selected), false);
    const retireRevParses = readLog().filter((line) =>
      line.includes("rev-parse --absolute-git-dir"),
    );
    for (const peer of peers) {
      assert.equal(
        retireRevParses.some((line) => line.startsWith(peer + "\t")),
        false,
        "retire --apply --path must not spawn git rev-parse for healthy peer " + peer,
      );
    }
  });

  // 3. WL-unreadable-git-identity still catches a colliding peer during inventory --path!
  const targetA = peers[0] as string;
  const peerB = peers[1] as string;
  const targetAAdmin = join(fx.common, "worktrees", "wt-peer-0");
  const origPeerBGit = readFileSync(join(peerB, ".git"));
  writeFileSync(join(peerB, ".git"), "gitdir: " + targetAAdmin + "\n");
  try {
    const collidedRows = await inventory({
      repo: fx.repo,
      cwd: fx.repo,
      inventoryPath: targetA,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      remoteReachability: "local-tracking",
      processes: () => ({ paths: [], complete: true, partial: false }),
    });
    assert.equal(collidedRows.length, 1);
    assert.equal(collidedRows[0]?.reason, "unreadable-git-identity");
  } finally {
    writeFileSync(join(peerB, ".git"), origPeerBGit);
  }
});

void test("Step 6.3 incremental peerDrift Δ re-verifies only new/changed peers and updates baseline; Step 6.4 skips refs/worktree git when ENOENT", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fx = makeFixture(t);
  const peers: string[] = [];
  for (let i = 0; i < 8; i++) {
    const { target } = fx.addDetached("wt-unchanged-" + i);
    peers.push(target);
  }
  const { target: candA } = fx.addDetached("wt-cand-a");
  const { target: candB } = fx.addDetached("wt-cand-b");

  const logPath = join(fx.root, "seal-fast.log");
  const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
  const concurrentPeer = join(fx.root, "wt-concurrent-new");

  // Multi-path batch retirement where a brand-new worktree is created by a
  // concurrent agent right before candidate 0 seals.
  await withPathPrefix(binDir, async () => {
    const flags = fx.baseFlags([
      "--apply",
      "--path",
      candA,
      "--path",
      candB,
      "--remote-reachability",
      "local-tracking",
    ]);
    const trustedIdx = flags.indexOf("--trusted-remote");
    if (trustedIdx >= 0) flags.splice(trustedIdx, 2);

    const res = await retire(
      flags,
      true,
      fx.env,
      fx.baseOverrides({
        onBeforeSeal: ({ candidateIndex }) => {
          if (candidateIndex === 0) {
            rmSync(logPath, { force: true });
            runGit(fx.repo, "worktree", "add", "-q", "--detach", concurrentPeer);
            // Clear log after creating the concurrent peer so we measure ONLY sealCandidate's calls!
            rmSync(logPath, { force: true });
          }
        },
      }),
    );

    assert.equal(res.rows.length, 2);
    for (const row of res.rows)
      assert.equal(row.verdict, "retired", row.reason + ": " + (row.message ?? ""));
    assert.equal(existsSync(candA), false);
    assert.equal(existsSync(candB), false);
    assert.equal(existsSync(concurrentPeer), true);

    const sealCalls = readLog();
    const revParses = sealCalls.filter((line) => line.includes("rev-parse --absolute-git-dir"));
    // Only candA + concurrentPeer should have run rev-parse in Step 6.3 peerDrift (NONE of the 8 unchanged peers!).
    assert.ok(
      revParses.some((line) => line.startsWith(concurrentPeer + "\t")),
      "new concurrent peer must be re-verified in Step 6.3 Δ",
    );
    for (const unchanged of peers) {
      assert.equal(
        revParses.some((line) => line.startsWith(unchanged + "\t")),
        false,
        "unchanged peer must NOT run git rev-parse in incremental Step 6.3 peerDrift: " + unchanged,
      );
    }
    // Step 6.4 refs/worktree/ fast-path: zero `for-each-ref ... refs/worktree/` calls during seal!
    const wtRefCalls = sealCalls.filter(
      (line) => line.includes("for-each-ref") && line.includes("refs/worktree/"),
    );
    assert.equal(
      wtRefCalls.length,
      0,
      "Step 6.4 must skip git for-each-ref refs/worktree/ when files layout has ENOENT refs/worktree & packed-refs",
    );
  });

  // Now verify Step 6.4 FALLS BACK to git for-each-ref when a real refs/worktree/ ref exists!
  const { target: candWithRef, admin: adminWithRef } = fx.addDetached("wt-with-ref");
  const head = runGit(candWithRef, "rev-parse", "HEAD").toString("utf8").trim();
  runGit(candWithRef, "update-ref", "refs/worktree/local-note", head);
  ageTree(candWithRef, adminWithRef);

  const pinned = await captureCheckoutPins(utf8PathBytes(candWithRef), utf8PathBytes(adminWithRef));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(fx.common, candWithRef), adminAdmissionKey(fx.common, adminWithRef)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const witnessDir = join(fx.root, "seal-ref-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  const userCfgPath = join(fx.configDir, "worktree.json");
  writeFileSync(userCfgPath, "{}", { mode: 0o600 });
  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      releasedAt,
      now,
      stallWitness: witness,
      processMount: idleProcessMount(),
      expectedPinsByTarget: new Map([[candWithRef, pinned.pins]]),
    }),
  );
  const cand = reval.candidates.find((c) => c.target === candWithRef);
  assert.ok(cand !== undefined && cand.decision.verdict === "pass");
  const refBaseline = reval.peerGitBaseline;
  const refMount = reval.mountTable;
  assert.ok(refBaseline !== undefined);
  assert.ok(refMount !== undefined);

  rmSync(logPath, { force: true });
  await withPathPrefix(binDir, () =>
    withGitSelection(async () => {
      const sealed = await sealCandidate({
        candidateIndex: 0,
        repo: fx.repo,
        common: fx.common,
        candidate: cand,
        pins: pinned.pins,
        baselineMountTable: refMount,
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: refBaseline,
        releasedAt,
        admission,
        hold,
        processMount: idleProcessMount(),
        journalDir: fx.journalDir,
        userConfigPath: userCfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(sealed.ok, true, sealed.ok ? "" : sealed.reason + ": " + sealed.detail);
      const wtRefCalls = readLog().filter(
        (line) => line.includes("for-each-ref") && line.includes("refs/worktree/"),
      );
      assert.equal(
        wtRefCalls.length,
        1,
        "Step 6.4 must fall back to git for-each-ref when refs/worktree/ exists",
      );
      const rec = JSON.parse(readFileSync(sealed.recoveryRecordPath, "utf8")) as {
        checksAttested: { worktreeRefOids: string[] };
      };
      assert.deepEqual(rec.checksAttested.worktreeRefOids, [head]);
    }),
  );

  // Also test Step 6.4 fallback when <admin>/packed-refs exists (even if refs/worktree/ is absent)
  // AND Step 6.3 peerDrift attack where peer1 -> peer2 AND peer2/gitdir was tampered!
  const { target: candPacked, admin: adminPacked } = fx.addDetached("wt-packed-refs");
  writeFileSync(
    join(adminPacked, "packed-refs"),
    "# pack-refs with: peeled fully-peeled sorted \n",
  );
  ageTree(candPacked, adminPacked);
  const pinnedPacked = await captureCheckoutPins(
    utf8PathBytes(candPacked),
    utf8PathBytes(adminPacked),
  );
  assert.equal(pinnedPacked.ok, true);
  const holdPacked = await admission.acquire(
    [pathAdmissionKey(fx.common, candPacked), adminAdmissionKey(fx.common, adminPacked)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(holdPacked);
  t.after(() => admission.release(holdPacked));
  const revalPacked = await withTestGit(() =>
    revalidateCandidates({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      releasedAt,
      now,
      stallWitness: witness,
      processMount: idleProcessMount(),
      expectedPinsByTarget: new Map([[candPacked, pinnedPacked.pins]]),
    }),
  );
  const candP = revalPacked.candidates.find((c) => c.target === candPacked);
  assert.ok(candP !== undefined && candP.decision.verdict === "pass");
  const packedBaseline = revalPacked.peerGitBaseline;
  const packedMount = revalPacked.mountTable;
  assert.ok(packedBaseline !== undefined);
  assert.ok(packedMount !== undefined);

  rmSync(logPath, { force: true });
  await withPathPrefix(binDir, () =>
    withGitSelection(async () => {
      const sealed = await sealCandidate({
        candidateIndex: 0,
        repo: fx.repo,
        common: fx.common,
        candidate: candP,
        pins: pinnedPacked.pins,
        baselineMountTable: packedMount,
        processScanObservedAt: revalPacked.processScanObservedAt,
        peerGitBaseline: packedBaseline,
        releasedAt,
        admission,
        hold: holdPacked,
        processMount: idleProcessMount(),
        journalDir: fx.journalDir,
        userConfigPath: userCfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(sealed.ok, true, sealed.ok ? "" : sealed.reason + ": " + sealed.detail);
      const wtRefCalls = readLog().filter(
        (line) => line.includes("for-each-ref") && line.includes("refs/worktree/"),
      );
      assert.equal(
        wtRefCalls.length,
        1,
        "Step 6.4 must fall back to git for-each-ref when <admin>/packed-refs exists",
      );
    }),
  );

  // Attack check: peer0/.git points to peer1's admin AND peer1Admin/gitdir is tampered to point to peer0/.git!
  const p0 = peers[0] as string;
  const p1Admin = join(fx.common, "worktrees", "wt-unchanged-1");
  const origP0Git = readFileSync(join(p0, ".git"));
  const origP1Back = readFileSync(join(p1Admin, "gitdir"));
  writeFileSync(join(p0, ".git"), "gitdir: " + p1Admin + "\n");
  writeFileSync(join(p1Admin, "gitdir"), join(p0, ".git") + "\n");
  try {
    const attackRes = await withTestGit(() =>
      sealCandidate({
        candidateIndex: 0,
        repo: fx.repo,
        common: fx.common,
        candidate: candP,
        pins: pinnedPacked.pins,
        baselineMountTable: packedMount,
        processScanObservedAt: revalPacked.processScanObservedAt,
        peerGitBaseline: packedBaseline,
        releasedAt,
        admission,
        hold: holdPacked,
        processMount: idleProcessMount(),
        journalDir: fx.journalDir,
        userConfigPath: userCfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      }),
    );
    assert.equal(
      attackRes.ok,
      false,
      "tampered peer1Admin/gitdir + peer0->peer1Admin must fail closed",
    );
    assert.equal(attackRes.reason, "unreadable-git-identity");
  } finally {
    writeFileSync(join(p0, ".git"), origP0Git);
    writeFileSync(join(p1Admin, "gitdir"), origP1Back);
  }
});

void test("1,024 linked worktrees complete with 0 inspection-timeout on --path and full-fleet passes, while a single stalled git still times out within 1.5s", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "id-1024-fleet-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  runGit(root, "init", "-q", "-b", "main", repo);
  runGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const common = realpathSync(join(repo, ".git"));
  const head = runGit(repo, "rev-parse", "HEAD").toString("utf8").trim();

  // Create 1,024 real physical linked worktrees without spawning 1,024 git processes.
  const wtRoot = join(root, "wts");
  const adminsRoot = join(common, "worktrees");
  mkdirSync(wtRoot, { recursive: true });
  mkdirSync(adminsRoot, { recursive: true });
  const peerCount = 1024;
  const targets: string[] = [];
  for (let i = 0; i < peerCount; i++) {
    const name = "wt-" + String(i).padStart(4, "0");
    const wt = join(wtRoot, name);
    const admin = join(adminsRoot, name);
    mkdirSync(wt);
    mkdirSync(admin);
    writeFileSync(join(wt, ".git"), "gitdir: " + admin + "\n");
    writeFileSync(join(admin, "HEAD"), head + "\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), join(wt, ".git") + "\n");
    targets.push(wt);
  }

  const entries = registrations(runGit(repo, "worktree", "list", "--porcelain", "-z"));
  assert.equal(entries.length, peerCount + 1);
  const selectedTarget = targets[512] as string;
  const selectedIdx = entries.findIndex((e) => e.pathValid && e.path === selectedTarget);
  assert.ok(selectedIdx > 0);

  const logPath = join(root, "fleet-git.log");
  const { binDir, readLog } = makeGitCounterBin(root, realGit, logPath);

  // 1. Targeted inventory --path <one> across 1,025 registrations: 0 inspection-timeout and <= 2 rev-parse calls.
  await withPathPrefix(binDir, async () => {
    const rows = await inventory({
      repo,
      cwd: repo,
      inventoryPath: selectedTarget,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      remoteReachability: "local-tracking",
      processes: () => ({ paths: [], complete: true, partial: false }),
    });
    assert.equal(rows.length, 1);
    const firstRow = first(rows, "selected inventory row");
    assert.equal(firstRow.path, selectedTarget);
    assert.notEqual(firstRow.reason, "inspection-timeout");
    const revParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
    assert.ok(
      revParses.length <= 2,
      "expected <= 2 rev-parse calls on 1,024-peer --path scan, got " + String(revParses.length),
    );
  });

  // 2. Fast-path resolveIdentities across all 1,025 registrations + inline peerGit capture: 0 timeouts.
  await withGitSelection(async () => {
    const program = gitProgram() ?? null;
    assert.ok(program !== null);
    const lookup = (data: string[]) => lookupIdentities(data, program);
    const fast = await resolveIdentities(entries, common, "git -C " + shellQuote(repo), lookup, {
      selectedIndices: new Set<number>([selectedIdx]),
      capturePeerGit: true,
    });
    assert.equal(fast.identities.filter((id) => id.timedOut === true).length, 0);
    assert.equal(fast.identities.filter((id) => id.candidate !== undefined).length, peerCount + 1);
    assert.equal(fast.peerGitEntries?.length, peerCount + 1);
  });

  // 3. Deterministic worker clock test: a 16-entry full-git batch with budget:8000 where each
  //    healthy git call takes 200 ms (3,200 ms total > 2,000 ms) succeeds with 0 timeouts,
  //    while every individual gitAdmin call stays capped at <= 1,500 ms.
  const slice16 = entries.slice(0, 16);
  const hex = (v: string) => Buffer.from(v, "latin1").toString("hex");
  const workerUrl = new URL("./identity-worker.ts", import.meta.url).href;
  const timeoutsFile = join(root, "seen-timeouts.json");
  const slowWorkerOut = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { spawnSync } from "node:child_process";',
        'import { realpathSync, statSync, writeFileSync } from "node:fs";',
        "const { writeIdentityBatch } = await import(process.argv[1]);",
        "const outFile = process.argv[2];",
        "let clockMs = 1000;",
        "performance.now = () => clockMs;",
        "const seenTimeouts = [];",
        "writeIdentityBatch(process.argv.slice(3), {",
        "  stat: (p) => statSync(p, { bigint: true }),",
        '  realpath: (p) => realpathSync.native(p, { encoding: "buffer" }),',
        "  gitAdmin(program, cwd, timeout) {",
        "    seenTimeouts.push(timeout);",
        "    clockMs += 200;",
        '    const r = spawnSync(program, ["--no-optional-locks", "rev-parse", "--absolute-git-dir"], { cwd, env: { LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, timeout, stdio: ["ignore", "pipe", "pipe"] });',
        "    if (r.status !== 0) throw new Error('git failed');",
        "    return r.stdout.subarray(0, r.stdout.length - 1);",
        "  },",
        "});",
        "writeFileSync(outFile, JSON.stringify({ clockMs, seenTimeouts }));",
      ].join("\n"),
      workerUrl,
      timeoutsFile,
      hex(realGit),
      hex(common),
      "budget:8000",
      ...slice16.map((e) => hex(e.raw)),
    ],
    { timeout: 10000 },
  );
  const recorded = JSON.parse(readFileSync(timeoutsFile, "utf8")) as {
    clockMs: number;
    seenTimeouts: number[];
  };
  assert.equal(recorded.clockMs, 1000 + 16 * 200);
  const parsedSlow = parseBatch(
    {
      status: 0,
      signal: null,
      error: undefined,
      stdout: slowWorkerOut,
      stderr: Buffer.alloc(0),
    },
    16,
  );
  assert.equal(parsedSlow.ok, true);
  assert.equal(parsedSlow.rows.filter((r) => r.kind === "found").length, 16);
  assert.equal(recorded.seenTimeouts.length, 16);
  for (const tMs of recorded.seenTimeouts)
    assert.ok(
      tMs > 0 && tMs <= 1500,
      "per-call git timeout must stay <= 1500ms, got " + String(tMs),
    );

  // 4. Single stalled git inside a 16-entry batch still fails closed with timedOut: true.
  const stallOneBin = join(root, "stall-one-bin");
  mkdirSync(stallOneBin, { mode: 0o700 });
  const stalledWt = targets[0] as string;
  writeFileSync(
    join(stallOneBin, "git"),
    [
      "#!/bin/sh",
      'if [ "$PWD" = ' +
        shellQuote(stalledWt) +
        ' ] && [ "$3" = "--absolute-git-dir" ]; then exec sleep 10; fi',
      "exec " + shellQuote(realGit) + ' "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  await withPathPrefix(stallOneBin, () =>
    withGitSelection(async () => {
      const stallProgram = gitProgram() ?? null;
      assert.ok(stallProgram !== null);
      const res = await resolveIdentities(slice16, common, "git -C " + shellQuote(repo), (data) =>
        lookupIdentities(data, stallProgram),
      );
      assert.equal(
        res.identities.every((id) => id.timedOut === true),
        true,
      );
    }),
  );
});

void test("Step 6.3 fails closed on corrupted unchanged peer HEAD (dangling symlink, malformed, unreadable) and preserves relative gitdir / broken .git / hardlinked .git parity", async (t) => {
  const runRetireCase = async (
    label: string,
    setup: (fx: ReturnType<typeof makeFixture>) => {
      targets: string[];
      onBeforeSeal?: (ev: { candidateIndex: number }) => void;
      cleanup?: () => void;
    },
    check: (rows: Awaited<ReturnType<typeof retire>>["rows"], targets: string[]) => void,
  ) => {
    await t.test(label, async (st) => {
      const fx = makeFixture(st);
      const cfg = setup(fx);
      if (cfg.cleanup !== undefined) st.after(cfg.cleanup);
      const flags = fx.baseFlags([
        "--apply",
        ...cfg.targets.flatMap((p) => ["--path", p]),
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);
      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides(cfg.onBeforeSeal === undefined ? {} : { onBeforeSeal: cfg.onBeforeSeal }),
      );
      check(res.rows, cfg.targets);
    });
  };

  await runRetireCase(
    "corrupted peer HEAD (dangling symlink) + concurrent peer drift before seal fails closed",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { admin: peer1Admin } = fx.addDetached("wt-peer1");
      const peer2 = join(fx.root, "wt-peer2-new");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          const headPath = join(peer1Admin, "HEAD");
          rmSync(headPath);
          symlinkSync("/nonexistent-head-target", headPath);
          runGit(fx.repo, "worktree", "add", "-q", "--detach", peer2);
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "keep");
      assert.equal(first(rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(targets[0] as string), true);
    },
  );

  await runRetireCase(
    "corrupted peer HEAD (malformed) + concurrent peer drift before seal fails closed",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { admin: peer1Admin } = fx.addDetached("wt-peer1");
      const peer2 = join(fx.root, "wt-peer2-new");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          writeFileSync(join(peer1Admin, "HEAD"), "not-a-valid-head\n");
          runGit(fx.repo, "worktree", "add", "-q", "--detach", peer2);
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "keep");
      assert.equal(first(rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(targets[0] as string), true);
    },
  );

  if (process.getuid?.() !== 0) {
    await runRetireCase(
      "corrupted peer HEAD (unreadable chmod 000) + concurrent peer drift before seal fails closed",
      (fx) => {
        const { target: cand } = fx.addDetached("wt-cand");
        const { admin: peer1Admin } = fx.addDetached("wt-peer1");
        const headPath = join(peer1Admin, "HEAD");
        const peer2 = join(fx.root, "wt-peer2-new");
        return {
          targets: [cand],
          onBeforeSeal: () => {
            chmodSync(headPath, 0o000);
            runGit(fx.repo, "worktree", "add", "-q", "--detach", peer2);
          },
          cleanup: () => {
            try {
              chmodSync(headPath, 0o644);
            } catch {
              // Best-effort restore for cleanup.
            }
          },
        };
      },
      (rows, targets) => {
        assert.equal(rows.length, 1);
        assert.equal(first(rows).verdict, "keep");
        assert.equal(first(rows).reason, "unreadable-git-identity");
        assert.equal(existsSync(targets[0] as string), true);
      },
    );
  }

  await runRetireCase(
    "corrupted peer HEAD alone (dangling symlink, no other peer .git drift) before seal fails closed",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { admin: peer1Admin } = fx.addDetached("wt-peer1");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          const headPath = join(peer1Admin, "HEAD");
          rmSync(headPath);
          symlinkSync("/nonexistent-head-target", headPath);
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "keep");
      assert.equal(first(rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(targets[0] as string), true);
    },
  );

  await runRetireCase(
    "valid relative gitdir on unchanged peer + concurrent peer drift before seal still retires cleanly",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { target: peer1 } = fx.addDetached("wt-peer1");
      writeFileSync(join(peer1, ".git"), "gitdir: ../repo/.git/worktrees/wt-peer1\n");
      const peer2 = join(fx.root, "wt-peer2-new");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          runGit(fx.repo, "worktree", "add", "-q", "--detach", peer2);
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "retired", first(rows).reason);
      assert.equal(existsSync(targets[0] as string), false);
    },
  );

  await runRetireCase(
    "broken peer .git at Step 6.3 fails closed",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { target: peer1 } = fx.addDetached("wt-peer1");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          writeFileSync(join(peer1, ".git"), "broken-not-gitdir\n");
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "keep");
      assert.equal(first(rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(targets[0] as string), true);
    },
  );

  await runRetireCase(
    "hardlinked peer .git at Step 6.3 fails closed",
    (fx) => {
      const { target: cand } = fx.addDetached("wt-cand");
      const { target: peer1 } = fx.addDetached("wt-peer1");
      const { target: peer2 } = fx.addDetached("wt-peer2");
      return {
        targets: [cand],
        onBeforeSeal: () => {
          rmSync(join(peer2, ".git"));
          linkSync(join(peer1, ".git"), join(peer2, ".git"));
        },
      };
    },
    (rows, targets) => {
      assert.equal(rows.length, 1);
      assert.equal(first(rows).verdict, "keep");
      assert.equal(first(rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(targets[0] as string), true);
    },
  );
});

void test("Step 6.4 falls back to git for-each-ref when <common>/packed-refs exists and records refs/worktree entries from it", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fx = makeFixture(t);
  const { target: cand, admin } = fx.addDetached("wt-common-packed");
  const head = runGit(cand, "rev-parse", "HEAD").toString("utf8").trim();

  // Put a refs/worktree/* entry in <common>/packed-refs while <admin>/refs/worktree
  // and <admin>/packed-refs are both ENOENT.
  writeFileSync(
    join(fx.common, "packed-refs"),
    "# pack-refs with: peeled fully-peeled sorted \n" + head + " refs/worktree/common-packed\n",
  );
  assert.equal(existsSync(join(admin, "packed-refs")), false);
  assert.equal(existsSync(join(admin, "refs", "worktree")), false);
  ageTree(cand, admin);

  const pinned = await captureCheckoutPins(utf8PathBytes(cand), utf8PathBytes(admin));
  assert.equal(pinned.ok, true);
  const admission = createLinuxAdmissionProvider({ lockDir: fx.lockDir });
  const hold = await admission.acquire(
    [pathAdmissionKey(fx.common, cand), adminAdmissionKey(fx.common, admin)],
    "exclusive",
    performance.now() + 2000,
  );
  assert.ok(hold);
  t.after(() => admission.release(hold));

  const witnessDir = join(fx.root, "common-packed-witness");
  mkdirSync(witnessDir, { mode: 0o700 });
  const witness = createLinuxStallWitness({ witnessDir });
  const userCfgPath = join(fx.configDir, "worktree.json");
  writeFileSync(userCfgPath, "{}", { mode: 0o600 });
  const releasedAt = Date.now() - 2000;
  const now = () => releasedAt + 500;

  const reval = await withTestGit(() =>
    revalidateCandidates({
      repo: fx.repo,
      cwd: fx.repo,
      defaultBranch: "main",
      refs: [],
      patterns: [],
      ownership: "none",
      minIdleHours: 1,
      remoteReachability: "local-tracking",
      releasedAt,
      now,
      stallWitness: witness,
      processMount: idleProcessMount(),
      expectedPinsByTarget: new Map([[cand, pinned.pins]]),
    }),
  );
  const candElig = reval.candidates.find((c) => c.target === cand);
  assert.ok(candElig !== undefined && candElig.decision.verdict === "pass");
  const baseline = reval.peerGitBaseline;
  const mountTable = reval.mountTable;
  assert.ok(baseline !== undefined);
  assert.ok(mountTable !== undefined);

  const logPath = join(fx.root, "common-packed-git.log");
  const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
  await withPathPrefix(binDir, () =>
    withGitSelection(async () => {
      const sealed = await sealCandidate({
        candidateIndex: 0,
        repo: fx.repo,
        common: fx.common,
        candidate: candElig,
        pins: pinned.pins,
        baselineMountTable: mountTable,
        processScanObservedAt: reval.processScanObservedAt,
        peerGitBaseline: baseline,
        releasedAt,
        admission,
        hold,
        processMount: idleProcessMount(),
        journalDir: fx.journalDir,
        userConfigPath: userCfgPath,
        now,
        retryCommand: "R",
        recoveryCommand: "H",
        exportCommand: "E",
      });
      assert.equal(sealed.ok, true, sealed.ok ? "" : sealed.reason + ": " + sealed.detail);
      const wtRefCalls = readLog().filter(
        (line) => line.includes("for-each-ref") && line.includes("refs/worktree/"),
      );
      assert.equal(
        wtRefCalls.length,
        1,
        "Step 6.4 must fall back to git for-each-ref when <common>/packed-refs exists",
      );
      const rec = JSON.parse(readFileSync(sealed.recoveryRecordPath, "utf8")) as {
        checksAttested: { worktreeRefOids: string[] };
      };
      assert.deepEqual(rec.checksAttested.worktreeRefOids, [head]);
    }),
  );
});

void test("R1: real git worktree add --relative-paths peer retires cleanly (zero drift and with drift) and catches tampered relative gitdir", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");

  await t.test(
    "zero drift with --relative-paths peer retires with 0 Step 6.3 rev-parse calls",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand } = fx.addDetached("wt-cand");
      const relPeer = join(fx.root, "wt-rel-peer");
      runGit(fx.repo, "worktree", "add", "-q", "--relative-paths", "--detach", relPeer);
      const relAdmin = join(fx.common, "worktrees", "wt-rel-peer");
      const peerDot = readFileSync(join(relPeer, ".git"), "utf8").trim();
      const adminBack = readFileSync(join(relAdmin, "gitdir"), "utf8").trim();
      assert.ok(
        peerDot.startsWith("gitdir: .."),
        "expected relative .git pointer, got: " + peerDot,
      );
      assert.ok(
        !adminBack.startsWith("/"),
        "expected relative admin/gitdir back-pointer, got: " + adminBack,
      );

      const logPath = join(fx.root, "rel-zero-drift.log");
      const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      await withPathPrefix(binDir, async () => {
        const res = await retire(
          flags,
          true,
          fx.env,
          fx.baseOverrides({
            onBeforeSeal: () => {
              rmSync(logPath, { force: true });
            },
          }),
        );
        assert.equal(res.rows.length, 1);
        assert.equal(
          first(res.rows).verdict,
          "retired",
          first(res.rows).reason + ": " + (first(res.rows).message ?? ""),
        );
        assert.equal(existsSync(cand), false);
        const revParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
        assert.equal(
          revParses.length,
          0,
          "unchanged --relative-paths peer must not trigger Step 6.3 peerDrift rev-parse",
        );
      });
    },
  );

  await t.test(
    "concurrent peer drift alongside --relative-paths peer still retires cleanly",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand } = fx.addDetached("wt-cand");
      const relPeer = join(fx.root, "wt-rel-peer");
      runGit(fx.repo, "worktree", "add", "-q", "--relative-paths", "--detach", relPeer);
      const newPeer = join(fx.root, "wt-drift-peer");
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides({
          onBeforeSeal: () => {
            runGit(fx.repo, "worktree", "add", "-q", "--detach", newPeer);
          },
        }),
      );
      assert.equal(res.rows.length, 1);
      assert.equal(
        first(res.rows).verdict,
        "retired",
        first(res.rows).reason + ": " + (first(res.rows).message ?? ""),
      );
      assert.equal(existsSync(cand), false);
    },
  );

  await t.test(
    "tampered relative admin/gitdir back-pointer between Step 5 and Step 6.3 fails closed",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand } = fx.addDetached("wt-cand");
      fx.addDetached("wt-other");
      const relPeer = join(fx.root, "wt-rel-peer");
      runGit(fx.repo, "worktree", "add", "-q", "--relative-paths", "--detach", relPeer);
      const relAdmin = join(fx.common, "worktrees", "wt-rel-peer");
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides({
          onBeforeSeal: () => {
            writeFileSync(join(relAdmin, "gitdir"), "../../../../wt-other/.git\n");
          },
        }),
      );
      assert.equal(res.rows.length, 1);
      assert.equal(first(res.rows).verdict, "keep");
      assert.equal(first(res.rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(cand), true);
    },
  );
});

void test("R2: healthy non-standard peers (config.worktree, fix#12, Unicode branch) skip Step 6.3 git rev-parse when unchanged and fail closed when mutated", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");

  await t.test(
    "unchanged config.worktree, fix#12, and Unicode branch peers trigger 0 Step 6.3 rev-parse calls",
    async (st) => {
      const fx = makeFixture(st);
      runGit(fx.repo, "config", "extensions.worktreeConfig", "true");
      const { target: cand } = fx.addDetached("wt-cand");
      for (let i = 0; i < 4; i++) {
        const { admin } = fx.addDetached("wt-cfg-" + i);
        writeFileSync(join(admin, "config.worktree"), "[core]\n\tbare = false\n");
      }
      const hashPeer = join(fx.root, "wt-hash-branch");
      runGit(fx.repo, "worktree", "add", "-q", "-b", "fix#12", hashPeer);
      const unicodePeer = join(fx.root, "wt-unicode-branch");
      runGit(fx.repo, "worktree", "add", "-q", "-b", "feat/café", unicodePeer);

      const logPath = join(fx.root, "r2-zero-drift.log");
      const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      await withPathPrefix(binDir, async () => {
        const res = await retire(
          flags,
          true,
          fx.env,
          fx.baseOverrides({
            onBeforeSeal: () => {
              rmSync(logPath, { force: true });
            },
          }),
        );
        assert.equal(res.rows.length, 1);
        assert.equal(
          first(res.rows).verdict,
          "retired",
          first(res.rows).reason + ": " + (first(res.rows).message ?? ""),
        );
        assert.equal(existsSync(cand), false);
        const revParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
        assert.equal(
          revParses.length,
          0,
          "unchanged config.worktree / fix#12 / Unicode peers must not spawn Step 6.3 rev-parse: " +
            revParses.join("; "),
        );
      });
    },
  );

  await t.test(
    "corrupting peer config.worktree between Step 5 and Step 6.3 fails closed",
    async (st) => {
      const fx = makeFixture(st);
      runGit(fx.repo, "config", "extensions.worktreeConfig", "true");
      const { target: cand } = fx.addDetached("wt-cand");
      const { admin: cfgAdmin } = fx.addDetached("wt-cfg-0");
      writeFileSync(join(cfgAdmin, "config.worktree"), "[core]\n\tbare = false\n");

      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides({
          onBeforeSeal: () => {
            writeFileSync(join(cfgAdmin, "config.worktree"), "[broken\n");
          },
        }),
      );
      assert.equal(res.rows.length, 1);
      assert.equal(first(res.rows).verdict, "keep");
      assert.equal(first(res.rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(cand), true);
    },
  );

  await t.test(
    "corrupting fix#12 peer HEAD between Step 5 and Step 6.3 fails closed",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand } = fx.addDetached("wt-cand");
      const hashPeer = join(fx.root, "wt-hash-branch");
      runGit(fx.repo, "worktree", "add", "-q", "-b", "fix#12", hashPeer);
      const hashAdmin = join(fx.common, "worktrees", "wt-hash-branch");

      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides({
          onBeforeSeal: () => {
            writeFileSync(join(hashAdmin, "HEAD"), "not-a-valid-head\n");
          },
        }),
      );
      assert.equal(res.rows.length, 1);
      assert.equal(first(res.rows).verdict, "keep");
      assert.equal(first(res.rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(cand), true);
    },
  );
});

void test("N1: adminFingerprints are bound to verification (Step 5 process-scan corruption, Step 6.3 delta-pass corruption, and primary config.worktree)", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const baseMountinfo = [
    "20 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "21 20 0:4 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  ].join("\n");

  await t.test(
    "corrupting peer HEAD during Step 5 process scan (+ concurrent drift before seal) fails closed",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand } = fx.addDetached("wt-cand");
      const { admin: peer1Admin } = fx.addDetached("wt-peer1");
      const peer2 = join(fx.root, "wt-peer2-new");
      let processScanCalls = 0;
      const processMount = createLinuxProcessMountProvider({
        readMountinfo: () => baseMountinfo,
        processSource: () => {
          processScanCalls++;
          // Call 1 = Step 3, Call 2 = Step 5 (after Step 5 resolveIdentities).
          if (processScanCalls === 2) {
            writeFileSync(join(peer1Admin, "HEAD"), "not-a-valid-head\n");
          }
          return {
            paths: [],
            complete: true,
            partial: false,
            match: () => ({ active: false, exposed: false }),
          };
        },
      });
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      const res = await retire(
        flags,
        true,
        fx.env,
        fx.baseOverrides({
          processMount,
          onBeforeSeal: () => {
            runGit(fx.repo, "worktree", "add", "-q", "--detach", peer2);
          },
        }),
      );
      assert.ok(processScanCalls >= 2, "expected Step 3 and Step 5 process scans");
      assert.equal(res.rows.length, 1);
      assert.equal(first(res.rows).verdict, "keep");
      assert.equal(first(res.rows).reason, "unreadable-git-identity");
      assert.equal(existsSync(cand), true);
    },
  );

  await t.test(
    "corrupting delta peer HEAD during Step 6.3 rev-parse does not poison updatedPeerGitBaseline for next candidate",
    async (st) => {
      const fx = makeFixture(st);
      const { target: cand1 } = fx.addDetached("wt-cand-1");
      const { target: cand2 } = fx.addDetached("wt-cand-2");
      const driftPeer = join(fx.root, "wt-drift-peer");
      const driftAdmin = join(fx.common, "worktrees", "wt-drift-peer");
      const markerFile = join(fx.root, "mutated-during-delta");

      // Wrapper runs real git, and the first time rev-parse --absolute-git-dir runs
      // inside driftPeer (during cand1's Step 6.3 delta pass), corrupts driftAdmin/HEAD
      // right after rev-parse succeeds.
      const binDir = join(fx.root, "delta-race-bin");
      mkdirSync(binDir, { mode: 0o700 });
      writeFileSync(
        join(binDir, "git"),
        [
          "#!/bin/sh",
          shellQuote(realGit) + ' "$@"',
          "rc=$?",
          'if [ "$rc" -eq 0 ] && [ "$PWD" = ' +
            shellQuote(driftPeer) +
            ' ] && [ "$3" = "--absolute-git-dir" ] && [ ! -f ' +
            shellQuote(markerFile) +
            " ]; then",
          "  : > " + shellQuote(markerFile),
          '  printf "not-a-valid-head\\n" > ' + shellQuote(join(driftAdmin, "HEAD")),
          "fi",
          "exit $rc",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );

      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand1,
        "--path",
        cand2,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      let sealedCount = 0;
      await withPathPrefix(binDir, async () => {
        const res = await retire(
          flags,
          true,
          fx.env,
          fx.baseOverrides({
            onBeforeSeal: () => {
              sealedCount++;
              if (sealedCount === 1) {
                runGit(fx.repo, "worktree", "add", "-q", "--detach", driftPeer);
              }
            },
          }),
        );
        assert.equal(existsSync(markerFile), true, "expected delta rev-parse race hook to fire");
        assert.equal(res.rows.length, 2);
        const row2 = res.rows.find((r) => r.path === cand2);
        assert.ok(row2 !== undefined);
        assert.equal(
          row2.verdict,
          "keep",
          "cand2 must not trust a fingerprint captured after delta-pass corruption",
        );
        assert.equal(row2.reason, "unreadable-git-identity");
        assert.equal(existsSync(cand2), true);
      });
    },
  );

  await t.test(
    "primary fingerprint covers <common>/config.worktree and escalates Step 6.3 when it changes",
    async (st) => {
      const fx = makeFixture(st);
      runGit(fx.repo, "config", "extensions.worktreeConfig", "true");
      const { target: cand } = fx.addDetached("wt-cand");
      const cfgPath = join(fx.common, "config.worktree");

      // Direct fingerprint sensitivity check: absent vs present vs modified vs symlink.
      const fpAbsent = capturePeerAdminFingerprint(fx.common, fx.common);
      assert.ok(fpAbsent !== undefined);
      writeFileSync(cfgPath, "[core]\n\tbare = false\n");
      const fpPresent = capturePeerAdminFingerprint(fx.common, fx.common);
      assert.ok(fpPresent !== undefined && fpPresent !== fpAbsent);
      writeFileSync(cfgPath, "[core]\n\tbare = false\n\tfileMode = true\n");
      const fpModified = capturePeerAdminFingerprint(fx.common, fx.common);
      assert.ok(fpModified !== undefined && fpModified !== fpPresent);
      rmSync(cfgPath);
      symlinkSync("/nonexistent-config-worktree", cfgPath);
      assert.equal(capturePeerAdminFingerprint(fx.common, fx.common), undefined);
      rmSync(cfgPath);
      assert.equal(capturePeerAdminFingerprint(fx.common, fx.common), fpAbsent);

      // Live retire --apply: adding <common>/config.worktree between Step 5 and Step 6.3
      // must change the primary fingerprint and escalate primary to git rev-parse in Step 6.3.
      const logPath = join(fx.root, "primary-cfg-drift.log");
      const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
      const flags = fx.baseFlags([
        "--apply",
        "--path",
        cand,
        "--remote-reachability",
        "local-tracking",
      ]);
      const ti = flags.indexOf("--trusted-remote");
      if (ti >= 0) flags.splice(ti, 2);

      await withPathPrefix(binDir, async () => {
        const res = await retire(
          flags,
          true,
          fx.env,
          fx.baseOverrides({
            onBeforeSeal: () => {
              rmSync(logPath, { force: true });
              writeFileSync(cfgPath, "[core]\n\tbare = false\n");
            },
          }),
        );
        assert.equal(res.rows.length, 1);
        assert.equal(
          first(res.rows).verdict,
          "retired",
          first(res.rows).reason + ": " + (first(res.rows).message ?? ""),
        );
        const primaryRevParses = readLog().filter(
          (line) =>
            line.startsWith(fx.repo + "\t") && line.includes("rev-parse --absolute-git-dir"),
        );
        assert.equal(
          primaryRevParses.length,
          1,
          "Step 6.3 must escalate primary to git rev-parse when <common>/config.worktree changes",
        );
      });
    },
  );
});

void test("PR-23a (1): 130-entry full-fleet preview skips git rev-parse on all healthy linked worktrees (<= 1 git call for primary)", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");
  const fx = makeFixture(t);
  const head = runGit(fx.repo, "rev-parse", "HEAD").toString("utf8").trim();
  const wtRoot = join(fx.root, "fleet-wts");
  const adminsRoot = join(fx.common, "worktrees");
  mkdirSync(wtRoot, { recursive: true });
  mkdirSync(adminsRoot, { recursive: true });

  const linkedTargets: string[] = [];
  for (let i = 0; i < 129; i++) {
    const name = "wt-full-" + String(i).padStart(3, "0");
    const wt = join(wtRoot, name);
    const admin = join(adminsRoot, name);
    mkdirSync(wt);
    mkdirSync(admin);
    writeFileSync(join(wt, ".git"), "gitdir: " + admin + "\n");
    writeFileSync(join(admin, "HEAD"), head + "\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), join(wt, ".git") + "\n");
    linkedTargets.push(wt);
  }

  const logPath = join(fx.root, "pr23a-full-preview.log");
  const { binDir, readLog } = makeGitCounterBin(fx.root, realGit, logPath);
  const flags = fx.baseFlags(["--remote-reachability", "local-tracking"]);
  const ti = flags.indexOf("--trusted-remote");
  if (ti >= 0) flags.splice(ti, 2);

  await withPathPrefix(binDir, async () => {
    const res = await retire(flags, true, fx.env, fx.baseOverrides());
    assert.equal(res.rows.length, 130, "expected 1 primary + 129 linked worktrees in full preview");
    const revParses = readLog().filter((line) => line.includes("rev-parse --absolute-git-dir"));
    assert.ok(
      revParses.length <= 1,
      "130-entry full preview must run <= 1 Phase-A git rev-parse (primary only), got " +
        String(revParses.length),
    );
    assert.equal(revParses.length, 1, "primary checkout must still run real git rev-parse");
    assert.equal(
      revParses[0]?.startsWith(fx.repo + "\t"),
      true,
      "the single git rev-parse must be for the primary checkout, got: " + String(revParses[0]),
    );
    for (const wt of linkedTargets) {
      assert.equal(
        revParses.some((line) => line.startsWith(wt + "\t")),
        false,
        "healthy linked worktree must skip git rev-parse in full preview: " + wt,
      );
    }
    const timeoutRows = res.rows.filter((r) => r.reason === "inspection-timeout");
    assert.equal(timeoutRows.length, 0);
    const unreadableRows = res.rows.filter((r) => r.reason === "unreadable-git-identity");
    assert.equal(unreadableRows.length, 0);
  });
});

void test("PR-23a (2): non-standard linked worktrees (config.worktree, reftable, [include], symlinked worktree, broken HEAD, mismatched gitdir) unconditionally fall back to git rev-parse in full preview", async (t) => {
  const realGit = (await testGitPath()) ?? assert.fail("Git is required");

  const runFallbackCase = async (
    label: string,
    opts: {
      reftable?: boolean;
      mutate: (ctx: {
        root: string;
        repo: string;
        common: string;
        target: string;
        targetAdmin: string;
        healthy: string;
      }) => {
        expectedFallbackPaths: string[];
        expectHealthySkip: boolean;
        expectFailClosed?: boolean;
      };
    },
  ) => {
    await t.test(label, async (st) => {
      const root = realpathSync(mkdtempSync(join(lockFixtureRoot(), "pr23a-fb-")));
      st.after(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      if (opts.reftable === true) {
        runGit(root, "init", "-q", "--ref-format=reftable", "-b", "main", repo);
      } else {
        runGit(root, "init", "-q", "-b", "main", repo);
      }
      runGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const target = join(root, "wt-target");
      const healthy = join(root, "wt-healthy");
      runGit(repo, "worktree", "add", "-q", "--detach", target);
      runGit(repo, "worktree", "add", "-q", "--detach", healthy);
      const common = realpathSync(join(repo, ".git"));
      const targetAdmin = join(common, "worktrees", "wt-target");

      const cfg = opts.mutate({ root, repo, common, target, targetAdmin, healthy });
      const logPath = join(root, "fb-git.log");
      const { binDir, readLog } = makeGitCounterBin(root, realGit, logPath);
      const witnessDir = join(root, "witness");
      mkdirSync(witnessDir, { mode: 0o700 });
      const witness = createLinuxStallWitness({ witnessDir });

      await withPathPrefix(binDir, () =>
        withGitSelection(async () => {
          const elig = await evaluateEligibility({
            ...emptyOptions(repo, repo),
            defaultBranch: "main",
            ownership: "none",
            remoteReachability: "local-tracking",
            stallWitness: witness,
            processMount: idleProcessMount(),
          });
          const revParses = readLog().filter((line) =>
            line.includes("rev-parse --absolute-git-dir"),
          );
          assert.ok(
            revParses.some((line) => line.startsWith(repo + "\t")),
            label + ": primary checkout must always run git rev-parse",
          );
          for (const expectedPath of cfg.expectedFallbackPaths) {
            assert.ok(
              revParses.some((line) => line.startsWith(expectedPath + "\t")),
              label +
                ": expected git rev-parse fallback for " +
                expectedPath +
                ", log=" +
                revParses.join("; "),
            );
          }
          if (cfg.expectHealthySkip) {
            assert.equal(
              revParses.some((line) => line.startsWith(healthy + "\t")),
              false,
              label + ": healthy sibling linked worktree must skip git rev-parse",
            );
          }
          if (cfg.expectFailClosed === true) {
            for (const c of elig.candidates) {
              assert.equal(c.decision.verdict, "keep", label + ": broken entry must fail closed");
            }
          }
        }),
      );
    });
  };

  await runFallbackCase("config.worktree", {
    mutate: ({ target, targetAdmin }) => {
      writeFileSync(join(targetAdmin, "config.worktree"), "[core]\n\tbare = false\n");
      return { expectedFallbackPaths: [target], expectHealthySkip: true };
    },
  });

  await runFallbackCase("reftable repository", {
    reftable: true,
    mutate: ({ target, healthy }) => ({
      expectedFallbackPaths: [target, healthy],
      expectHealthySkip: false,
    }),
  });

  await runFallbackCase("[include] in common config", {
    mutate: ({ common, target, healthy }) => {
      const cfgPath = join(common, "config");
      writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n[include]\n\tpath = /dev/null\n");
      return { expectedFallbackPaths: [target, healthy], expectHealthySkip: false };
    },
  });

  await runFallbackCase("symlinked worktree root", {
    mutate: ({ root, target }) => {
      const realMoved = join(root, "wt-target-real");
      renameSync(target, realMoved);
      symlinkSync(realMoved, target);
      return { expectedFallbackPaths: [realMoved], expectHealthySkip: true };
    },
  });

  await runFallbackCase("broken HEAD", {
    mutate: ({ target, targetAdmin }) => {
      writeFileSync(join(targetAdmin, "HEAD"), "not-a-valid-head\n");
      return { expectedFallbackPaths: [target], expectHealthySkip: true, expectFailClosed: true };
    },
  });

  await runFallbackCase("mismatched admin/gitdir back-pointer", {
    mutate: ({ common, target }) => {
      // Point target/.git at healthy's admin so forward pointer resolves to an admin
      // whose admin/gitdir back-pointer names healthy/.git rather than target/.git.
      const healthyAdmin = join(common, "worktrees", "wt-healthy");
      writeFileSync(join(target, ".git"), "gitdir: " + healthyAdmin + "\n");
      return { expectedFallbackPaths: [target], expectHealthySkip: true };
    },
  });

  await t.test(
    "direct mismatched admin/gitdir without collision falls back to git rev-parse (Node + native parity)",
    async (st) => {
      const root = realpathSync(mkdtempSync(join(lockFixtureRoot(), "pr23a-gitdir-direct-")));
      st.after(() => rmSync(root, { recursive: true, force: true }));
      const repo = join(root, "repo");
      runGit(root, "init", "-q", "-b", "main", repo);
      runGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const target = join(root, "wt-target");
      const healthy = join(root, "wt-healthy");
      runGit(repo, "worktree", "add", "-q", "--detach", target);
      runGit(repo, "worktree", "add", "-q", "--detach", healthy);
      const common = realpathSync(join(repo, ".git"));
      const entries = registrations(runGit(repo, "worktree", "list", "--porcelain", "-z"));
      // Mutate target's own admin/gitdir back-pointer after listing so there is NO admin collision.
      writeFileSync(join(common, "worktrees", "wt-target", "gitdir"), join(healthy, ".git") + "\n");

      const logPath = join(root, "direct-gitdir.log");
      const { binDir, readLog } = makeGitCounterBin(root, realGit, logPath);
      const primaryIndices = new Set<number>([0]);
      await withPathPrefix(binDir, () =>
        withGitSelection(async () => {
          const program = gitProgram() ?? null;
          assert.ok(program !== null);
          const res = await resolveIdentities(
            entries,
            common,
            "git -C " + shellQuote(repo),
            (data) => lookupIdentities(data, program),
            { selectedIndices: primaryIndices, capturePeerGit: true },
          );
          const revParses = readLog().filter((line) =>
            line.includes("rev-parse --absolute-git-dir"),
          );
          assert.ok(
            revParses.some((line) => line.startsWith(repo + "\t")),
            "primary must run git rev-parse",
          );
          assert.ok(
            revParses.some((line) => line.startsWith(target + "\t")),
            "mismatched admin/gitdir must unconditionally fall back to git rev-parse",
          );
          assert.equal(
            revParses.some((line) => line.startsWith(healthy + "\t")),
            false,
            "healthy linked peer must skip git rev-parse",
          );
          assert.equal(res.identities.filter((id) => id.candidate !== undefined).length, 3);

          // Verify byte-for-byte parity between Node worker and native writeIdentityBatch.
          const hex = (v: string) => Buffer.from(v, "latin1").toString("hex");
          const data = [
            hex(common),
            "peer-git",
            ...entries.map((e, i) => (primaryIndices.has(i) ? hex(e.raw) : "p:" + hex(e.raw))),
          ];
          const nodeTransport = await lookupIdentities(data, program);
          const nativeOut = execFileSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              "const { writeNativeIdentity } = await import(process.argv[1]); writeNativeIdentity(process.argv.slice(2));",
              new URL("./git.ts", import.meta.url).href,
              hex(join(binDir, "git")),
              ...data,
            ],
            { timeout: 10000 },
          );
          assert.equal(nativeOut.toString("latin1"), nodeTransport.stdout.toString("latin1"));
        }),
      );
    },
  );
});

void test("PR-23a (3): 4-wide concurrent classifyAll preserves listing order, stops scheduling on failure, reports lowest failing at, and fails closed globally on cross-batch admin collision + batch-2 timeout", async () => {
  const common = "/repo/.git";
  const hex = (value: string) => Buffer.from(value, "latin1").toString("hex");
  const head = "a".repeat(40);
  const makeEntry = (index: number): Registration => {
    const path = "/worktrees/wt-" + String(index).padStart(3, "0");
    return {
      id: "wt-" + String(index).padStart(3, "0"),
      path,
      raw: path,
      branch: null,
      head,
      primary: index === 0,
      pathValid: true,
      valid: true,
      locked: false,
      prunable: false,
    };
  };
  const okBatch = (data: string[], startIndex: number, includePeer: boolean) => {
    const headerCount = data[1] === "peer-git" ? 2 : 1;
    const tokens = data.slice(headerCount);
    const lines: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] as string;
      const pHex = token.startsWith("p:") ? token.slice(2) : token;
      const globalIdx = startIndex + i;
      const adminPath = common + "/worktrees/wt-" + String(globalIdx).padStart(3, "0");
      lines.push("SR1 BEGIN " + String(i));
      lines.push(
        "SR1 FOUND " +
          String(i) +
          " " +
          pHex +
          " " +
          hex(adminPath) +
          " 100 " +
          String(1000 + globalIdx),
      );
      if (includePeer) {
        lines.push("SR1 PEER " + String(i) + " missing");
        lines.push("SR1 FP " + String(i) + " " + String(globalIdx).padStart(64, "0"));
      }
    }
    lines.push("SR1 END " + String(tokens.length));
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // (a) 6 async batches (384 paths): proves 4-wide concurrency and strict listing-order assembly.
  const paths384 = Array.from(
    { length: 384 },
    (_, i) => "/worktrees/wt-" + String(i).padStart(3, "0"),
  );
  let inFlight = 0;
  let maxInFlight = 0;
  let dispatched = 0;
  const concurrentLookup: Lookup = async (data) => {
    const batchIdx = dispatched++;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    // Reverse completion order within the first 4-wide wave to prove listing-order assembly.
    await delay(batchIdx < 4 ? (4 - batchIdx) * 10 : 5);
    inFlight--;
    return okBatch(data, batchIdx * 64, true);
  };
  const allOk = await classifyAll(paths384, common, concurrentLookup, {
    selectedIndices: new Set([0]),
    capturePeerGit: true,
  });
  assert.equal(allOk.failed, false);
  assert.equal(allOk.rows.length, 384);
  assert.equal(maxInFlight, 4, "classifyAll must run up to 4 concurrent batches");
  assert.equal(allOk.peerGitEntries?.length, 384);
  assert.ok(allOk.adminFingerprints !== undefined);
  assert.equal(allOk.adminFingerprints.length, 384);
  for (let i = 0; i < 384; i++) {
    const row = allOk.rows[i];
    assert.equal(row?.kind, "found");
    assert.equal(row.target, paths384[i]);
    assert.equal(allOk.adminFingerprints[i], String(i).padStart(64, "0"));
  }

  // (b) Stop scheduling on first failure and report the LOWEST failing registration index `at`
  //     across out-of-order in-flight batches (batch 2 fails first at 131, batch 1 fails later at 71).
  const launchedBatches: number[] = [];
  let failDispatch = 0;
  const outOfOrderFailureLookup: Lookup = async (data) => {
    const batchIdx = failDispatch++;
    launchedBatches.push(batchIdx);
    const tokens = data.slice(1);
    if (batchIdx === 2) {
      await delay(5);
      const lines: string[] = [];
      for (let i = 0; i < 3; i++) {
        lines.push("SR1 BEGIN " + String(i));
        lines.push("SR1 ABSENT " + String(i) + " ROOT ENOENT -");
      }
      lines.push("SR1 BEGIN 3");
      lines.push("SR1 TIMEOUT 3 " + (tokens[3] as string).replace(/^p:/u, ""));
      lines.push("SR1 END 4");
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
        stderr: Buffer.alloc(0),
      };
    }
    if (batchIdx === 3) {
      await delay(10);
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(
          "SR1 BEGIN 0\nSR1 ABSENT 0 ROOT ENOENT -\nSR1 BEGIN 1\nSR1 UNKNOWN 1 -\nSR1 END 2\n",
          "latin1",
        ),
        stderr: Buffer.alloc(0),
      };
    }
    if (batchIdx === 0) {
      await delay(20);
      return okBatch(data, 0, false);
    }
    // batchIdx === 1 finishes LAST (35 ms) with UNKNOWN at local index 7 => global index 71.
    await delay(35);
    const lines: string[] = [];
    for (let i = 0; i < 7; i++) {
      lines.push("SR1 BEGIN " + String(i));
      lines.push("SR1 ABSENT " + String(i) + " ROOT ENOENT -");
    }
    lines.push("SR1 BEGIN 7");
    lines.push("SR1 UNKNOWN 7 -");
    lines.push("SR1 END 8");
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };
  const lowestAtRes = await classifyAll(paths384, common, outOfOrderFailureLookup);
  assert.deepEqual(
    launchedBatches,
    [0, 1, 2, 3],
    "classifyAll must stop scheduling batches 4 and 5 after in-flight failure",
  );
  assert.equal(lowestAtRes.failed, true);
  assert.equal(
    lowestAtRes.at,
    71,
    "must report lowest failing registration index across in-flight batches",
  );
  assert.equal(lowestAtRes.rows.length, 72);

  // (c) Cross-batch admin collision (entry 5 in batch 0 <-> entry 70 in batch 1) +
  //     timeout on batch 2 (entry 130) + faster timeout on batch 3 (entry 192):
  //     all 200 entries fail closed globally with lowest `at = 130`.
  const entries200 = Array.from({ length: 200 }, (_, i) => makeEntry(i));
  const sharedAdminHex = hex(common + "/worktrees/wt-005");
  let collisionDispatch = 0;
  const crossBatchCollisionOnlyLookup: Lookup = async (data) => {
    const batchIdx = collisionDispatch++;
    await delay((4 - batchIdx) * 8);
    const tokens = data.slice(1);
    const lines: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const globalIdx = batchIdx * 64 + i;
      const pHex = (tokens[i] as string).replace(/^p:/u, "");
      const isColliding = globalIdx === 5 || globalIdx === 70;
      const adminHex = isColliding
        ? sharedAdminHex
        : hex(common + "/worktrees/wt-" + String(globalIdx).padStart(3, "0"));
      const ino = isColliding ? "9999" : String(1000 + globalIdx);
      lines.push("SR1 BEGIN " + String(i));
      lines.push("SR1 FOUND " + String(i) + " " + pHex + " " + adminHex + " 100 " + ino);
    }
    lines.push("SR1 END " + String(tokens.length));
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };
  const collisionOnly = await resolveIdentities(
    entries200,
    common,
    "git -C /repo",
    crossBatchCollisionOnlyLookup,
    { selectedIndices: new Set([0]) },
  );
  assert.equal(
    collisionOnly.identities[5]?.candidate,
    undefined,
    "batch-0 colliding entry blocked",
  );
  assert.equal(
    collisionOnly.identities[70]?.candidate,
    undefined,
    "batch-1 colliding entry blocked",
  );
  assert.ok(collisionOnly.identities[0]?.candidate !== undefined, "non-colliding entry passes");
  assert.ok(collisionOnly.identities[199]?.candidate !== undefined, "non-colliding entry passes");

  let collisionTimeoutDispatch = 0;
  const crossBatchCollisionPlusTimeoutLookup: Lookup = async (data) => {
    const batchIdx = collisionTimeoutDispatch++;
    const tokens = data.slice(1);
    if (batchIdx === 3) {
      // Finishes faster than batch 2 with TIMEOUT at global index 192.
      await delay(5);
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(
          "SR1 BEGIN 0\nSR1 TIMEOUT 0 " +
            (tokens[0] as string).replace(/^p:/u, "") +
            "\nSR1 END 1\n",
          "latin1",
        ),
        stderr: Buffer.alloc(0),
      };
    }
    if (batchIdx === 2) {
      // Finishes later than batch 3 with TIMEOUT at global index 130 (lower `at`!).
      await delay(25);
      const lines: string[] = [];
      for (let i = 0; i < 2; i++) {
        const globalIdx = 128 + i;
        const pHex = (tokens[i] as string).replace(/^p:/u, "");
        lines.push("SR1 BEGIN " + String(i));
        lines.push(
          "SR1 FOUND " +
            String(i) +
            " " +
            pHex +
            " " +
            hex(common + "/worktrees/wt-" + String(globalIdx).padStart(3, "0")) +
            " 100 " +
            String(1000 + globalIdx),
        );
      }
      lines.push("SR1 BEGIN 2");
      lines.push("SR1 TIMEOUT 2 " + (tokens[2] as string).replace(/^p:/u, ""));
      lines.push("SR1 END 3");
      return {
        status: 0,
        signal: null,
        error: undefined,
        stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
        stderr: Buffer.alloc(0),
      };
    }
    // Batches 0 and 1 succeed with cross-batch admin collision (5 <-> 70).
    await delay(15);
    const lines: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const globalIdx = batchIdx * 64 + i;
      const pHex = (tokens[i] as string).replace(/^p:/u, "");
      const isColliding = globalIdx === 5 || globalIdx === 70;
      const adminHex = isColliding
        ? sharedAdminHex
        : hex(common + "/worktrees/wt-" + String(globalIdx).padStart(3, "0"));
      const ino = isColliding ? "9999" : String(1000 + globalIdx);
      lines.push("SR1 BEGIN " + String(i));
      lines.push("SR1 FOUND " + String(i) + " " + pHex + " " + adminHex + " 100 " + ino);
    }
    lines.push("SR1 END " + String(tokens.length));
    return {
      status: 0,
      signal: null,
      error: undefined,
      stdout: Buffer.from(lines.join("\n") + "\n", "latin1"),
      stderr: Buffer.alloc(0),
    };
  };
  const globalFail = await resolveIdentities(
    entries200,
    common,
    "git -C /repo",
    crossBatchCollisionPlusTimeoutLookup,
    { selectedIndices: new Set([0]) },
  );
  assert.equal(globalFail.identities.length, 200);
  const expectedNext =
    "git -C " + shellQuote(entries200[130]?.path ?? "") + " rev-parse --absolute-git-dir";
  for (let i = 0; i < 200; i++) {
    assert.equal(
      globalFail.identities[i]?.candidate,
      undefined,
      "entry " + i + " must fail closed",
    );
    assert.equal(globalFail.identities[i]?.timedOut, true, "entry " + i + " must carry timedOut");
    assert.equal(
      globalFail.identities[i]?.next,
      expectedNext,
      "entry " + i + " must point to lowest failing index 130, not 192",
    );
  }
});
