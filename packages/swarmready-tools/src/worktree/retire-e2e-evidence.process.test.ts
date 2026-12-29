import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createEvidenceStore } from "../evidence/create.ts";
import { ageTree, cliPath, first, makeFixture } from "../test/retire-e2e-fixture.ts";
import { childProcess } from "../test/worktree-process.ts";
import { retire } from "./retire.ts";

const { spawnSync } = childProcess;

// =========================================================================
// 13. WL-evidence-discard sidebar rejection on --mode auto / --branch / missing --apply
// =========================================================================
void test("WL-evidence-discard rejects confirmation on --mode auto, --branch, and missing --apply with discard-rejected -> E", async (t) => {
  const fx = makeFixture(t);
  const { target } = fx.addDetached("wt-discard-guard");
  const file = join(target, "out.log");
  writeFileSync(file, "confirmed");
  const digest = createHash("sha256").update("confirmed").digest("hex");
  for (const extra of [
    ["--apply", "--mode", "auto", "--path", target, "--discard-evidence", "out.log=" + digest],
    ["--apply", "--branch", "feat", "--discard-evidence", "out.log=" + digest],
    ["--apply", "--path", target, "--path", target, "--discard-evidence", "out.log=" + digest],
    ["--path", target, "--discard-evidence", "out.log=" + digest],
  ]) {
    const res = await retire(fx.baseFlags(extra), true, fx.env, fx.baseOverrides());
    assert.equal(res.rows.length, 1, extra.join(" "));
    const row = first(res.rows, extra.join(" "));
    assert.equal(row.verdict, "keep", extra.join(" "));
    assert.equal(row.reason, "discard-rejected", extra.join(" "));
    assert.equal(row.next, "echo export", extra.join(" "));
    assert.equal(readFileSync(file, "utf8"), "confirmed", extra.join(" "));
  }
  const applied = await retire(
    fx.baseFlags(["--apply", "--path", target, "--discard-evidence", "out.log=" + digest]),
    true,
    fx.env,
    fx.baseOverrides(),
  );
  assert.equal(existsSync(file), false, JSON.stringify(applied.rows));
});

function evidenceRetireFixture(t: TestContext, evidenceConfig?: Record<string, unknown>) {
  const fx = makeFixture(t);
  const { root, repo } = fx;
  const { target, admin } = fx.addDetached("wt-ev-cli");
  writeFileSync(join(target, ".gitignore"), "evidence/\n");
  fx.git(target, "add", ".gitignore");
  fx.git(
    target,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-m",
    "Ignore evidence",
  );
  const head = fx.git(target, "rev-parse", "HEAD");
  // Push HEAD to origin so the publication gate passes.
  fx.git(target, "push", "origin", head + ":refs/heads/published-ev");
  mkdirSync(join(target, "evidence"), { recursive: true });
  writeFileSync(join(target, "evidence", "a.txt"), "alpha-data\n");
  writeFileSync(join(target, "evidence", "b.txt"), "beta-data\n");
  ageTree(target, admin);

  const storeRoot = join(root, "evidence-store");
  const configPath = join(root, "retire-evidence.json");
  if (evidenceConfig !== undefined) {
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        projectId: "ev-demo",
        exclude: [],
        steps: [],
        retire: {
          requiresStoppedServices: true,
          evidence: evidenceConfig,
          onFailure: "keep-worktree",
          removeCheckoutAfter: "recheck",
        },
        commands: {
          setup: "setup",
          allocateRetry: "allocate",
          inspectResource: "inspect",
          applyProfileAfterStop: "apply",
          releaseRetry: "retry",
        },
      }),
      { mode: 0o600 },
    );
  }
  const previousWithin = process.env.AGENT_EVIDENCE_ROOT_WITHIN;
  process.env.AGENT_EVIDENCE_ROOT_WITHIN = root;
  t.after(() => {
    if (previousWithin === undefined) delete process.env.AGENT_EVIDENCE_ROOT_WITHIN;
    else process.env.AGENT_EVIDENCE_ROOT_WITHIN = previousWithin;
  });
  const repoStore = createEvidenceStore({
    root: storeRoot,
    quotas: { diskHeadroomBytes: 0 },
  }).openRepo({ worktree: target });

  const cliEnv: NodeJS.ProcessEnv = {
    ...fx.env.env,
    AGENT_EVIDENCE_ROOT_WITHIN: root,
  };
  writeFileSync(join(fx.configDir, "worktree.json"), JSON.stringify({ containers: "none" }), {
    mode: 0o600,
  });
  const runRetireCli = (
    extraFlags: readonly string[],
    extraEnv: NodeJS.ProcessEnv = {},
    cwdOverride?: string,
  ) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../test/idle-process.ts", import.meta.url).href,
        cliPath,
        "worktree",
        "retire",
        ...fx.baseFlags([
          "--apply",
          "--path",
          target,
          "--ignored-evidence",
          "evidence/*",
          ...(evidenceConfig === undefined ? [] : ["--config", configPath]),
          ...extraFlags,
        ]),
        "--json",
      ],
      { cwd: cwdOverride ?? repo, env: { ...cliEnv, ...extraEnv }, encoding: "utf8" },
    );

  return { root, repo, target, admin, storeRoot, configPath, repoStore, runRetireCli };
}

void test("WL-evidence-export-proof retire CLI verifies complete sets via supervised helper and retires valid checkouts", async (t) => {
  const f = evidenceRetireFixture(t);
  const proofFlags = [
    "--evidence-proof",
    "set",
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ];
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });
  const res = f.runRetireCli(proofFlags);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const row = first(
    (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(row.verdict, "retired", res.stdout);
  assert.equal(row.reason, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("WL-evidence-export-proof retire CLI keeps on missing, partial, extra, tampered, stray, corrupt-link, override-rejected, and boundary-violating sets", async (t) => {
  // 1. Missing run / partial / extra / stray / tampered / corrupt link.
  {
    const f = evidenceRetireFixture(t);
    const proofFlags = [
      "--evidence-proof",
      "set",
      "--evidence-root",
      f.storeRoot,
      "--evidence-repo",
      f.repoStore.repo,
    ];
    const checkKeep = (label: string, extraEnv: NodeJS.ProcessEnv = {}) => {
      const res = f.runRetireCli(proofFlags, extraEnv);
      assert.equal(res.status, 0, label + ": " + res.stdout + res.stderr);
      const row = first(
        (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
      );
      assert.equal(row.verdict, "keep", label);
      assert.equal(row.reason, "evidence-export-proof", label);
      assert.equal(existsSync(f.target), true, label);
    };

    // Missing export.
    checkKeep("missing");

    // Partial set (only a.txt exported and pinned).
    const partial = await f.repoStore.putFiles({ producer: "e2e" }, ["evidence/a.txt"]);
    await f.repoStore.pin({ runIds: [partial.runId], ref: "pr-1", reason: "partial", days: null });
    checkKeep("partial");

    // Complete pinned set.
    const full = await f.repoStore.putFiles({ producer: "e2e" }, [
      "evidence/a.txt",
      "evidence/b.txt",
    ]);
    await f.repoStore.pin({ runIds: [full.runId], ref: "pr-1", reason: "full", days: null });

    // Store root outside AGENT_EVIDENCE_ROOT_WITHIN fails closed.
    const otherBoundary = join(f.root, "other-boundary");
    mkdirSync(otherBoundary, { recursive: true, mode: 0o700 });
    checkKeep("outside-boundary", { AGENT_EVIDENCE_ROOT_WITHIN: otherBoundary });

    // Extra unexported file in checkout.
    const extraFile = join(f.target, "evidence", "c.txt");
    writeFileSync(extraFile, "gamma\n");
    ageTree(f.target, f.admin);
    checkKeep("extra-checkout-file");
    rmSync(extraFile);
    ageTree(f.target, f.admin);

    // Stray unlisted file inside runs/<id>/files/.
    const stray = join(full.directory, "files", "unlisted.txt");
    writeFileSync(stray, "stray\n", { mode: 0o400 });
    checkKeep("stray-store-file");
    rmSync(stray);

    // Tampered stored file bytes (keep 0o400 mode so digest check catches it).
    const storedA = join(full.directory, "files", "evidence", "a.txt");
    const savedA = readFileSync(storedA);
    chmodSync(storedA, 0o600);
    writeFileSync(storedA, "tampered!!\n");
    chmodSync(storedA, 0o400);
    checkKeep("tampered-store-file");
    chmodSync(storedA, 0o600);
    writeFileSync(storedA, savedA);
    chmodSync(storedA, 0o400);

    // Corrupt required store link (links/by-day/...).
    const byDayDir = join(f.storeRoot, "v2", ...f.repoStore.repo.split("/"), "links", "by-day");
    const dayBucket = first(readdirSync(byDayDir));
    const linkPath = join(byDayDir, dayBucket, full.runId + ".json");
    const savedLink = readFileSync(linkPath);
    writeFileSync(linkPath, "{corrupt");
    checkKeep("corrupt-link");
    writeFileSync(linkPath, savedLink);
  }

  // 2. sensitivityOverride.approved === true is rejected by default and accepted only with config opt-in.
  {
    const f = evidenceRetireFixture(t, {
      verify: "set-v2",
      timeoutSeconds: 10,
      maxMiB: 16,
    });
    rmSync(join(f.target, "evidence", "b.txt"));
    const secretFile = join(f.target, "evidence", "a.txt");
    writeFileSync(
      secretFile,
      "-----BEGIN PRIVATE KEY-----\nfake-test-key\n-----END PRIVATE KEY-----\n",
    );
    ageTree(f.target, f.admin);
    const { runId } = await f.repoStore.putFiles(
      {
        producer: "e2e",
        approveSensitive: true,
        approvalReason: "owner approved fixture for test",
      },
      ["evidence/a.txt"],
    );
    await f.repoStore.pin({ runIds: [runId], ref: "pr-1", reason: "approved", days: null });
    const rootRepoFlags = ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo];
    // Default (allowSensitivityOverride omitted = false) rejects.
    const rejected = f.runRetireCli(rootRepoFlags);
    assert.equal(rejected.status, 0, rejected.stdout + rejected.stderr);
    assert.equal(
      first((JSON.parse(rejected.stdout) as { data: { reason: string }[] }).data).reason,
      "evidence-export-proof",
    );
    assert.equal(existsSync(f.target), true);

    // Explicit opt-in in config allows it and retires cleanly.
    const rawCfg = JSON.parse(readFileSync(f.configPath, "utf8")) as {
      retire: { evidence: Record<string, unknown> };
    };
    rawCfg.retire.evidence.allowSensitivityOverride = true;
    writeFileSync(f.configPath, JSON.stringify(rawCfg), { mode: 0o600 });
    const accepted = f.runRetireCli(rootRepoFlags);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.equal(
      first((JSON.parse(accepted.stdout) as { data: { verdict: string; reason: string }[] }).data)
        .verdict,
      "retired",
    );
    assert.equal(existsSync(f.target), false);
  }
});

void test("WL-evidence-export-proof retire --config enforces set-v2, refuses downgrade, and stays fail-closed without root/repo", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 10,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });

  // Refuses downgrade to off or file (exit 2 WORKTREE_USAGE).
  for (const args of [
    ["--evidence-proof", "off"],
    [
      "--evidence-proof",
      "file",
      "--evidence-root",
      f.storeRoot,
      "--evidence-repo",
      f.repoStore.repo,
    ],
    ["--evidence-root", f.storeRoot],
    ["--evidence-repo", f.repoStore.repo],
  ]) {
    const res = f.runRetireCli(args);
    assert.equal(res.status, 2, JSON.stringify(args) + ": " + res.stdout + res.stderr);
    assert.match(res.stdout, /WORKTREE_USAGE/u);
    assert.equal(existsSync(f.target), true);
  }

  // Omitting --evidence-proof, --evidence-root, and --evidence-repo stays fail-closed on evidence files.
  const omitted = f.runRetireCli([]);
  assert.equal(omitted.status, 0, omitted.stdout + omitted.stderr);
  const omittedRow = first(
    (JSON.parse(omitted.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(omittedRow.verdict, "keep");
  assert.equal(omittedRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Providing --evidence-root + --evidence-repo honors config verify: "set-v2" even when --evidence-proof is omitted.
  const honored = f.runRetireCli([
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ]);
  assert.equal(honored.status, 0, honored.stdout + honored.stderr);
  assert.equal(
    first((JSON.parse(honored.stdout) as { data: { verdict: string }[] }).data).verdict,
    "retired",
  );
  assert.equal(existsSync(f.target), false);
});

void test("WL-stalled-fuse retire CLI kills stalled evidence-proof helper within timeoutSeconds", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 1,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-713", reason: "durable proof", days: null });

  const stallHook = join(f.root, "stall-proof-worker.mjs");
  const startedMarker = join(f.root, "stall-started");
  const survivedMarker = join(f.root, "stall-survived");
  writeFileSync(
    stallHook,
    `
    import { writeFileSync } from "node:fs";
    if (process.argv.some((a) => String(a).includes('"op":"verifyRun"'))) {
      writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
      writeFileSync(${JSON.stringify(survivedMarker)}, "1");
    }
    `,
  );
  const res = f.runRetireCli(
    ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo],
    { NODE_OPTIONS: "--import " + stallHook },
  );
  assert.equal(existsSync(startedMarker), true, "stalled evidence-proof helper must have launched");
  const stalledPid = Number(readFileSync(startedMarker, "utf8").trim());
  assert.ok(Number.isInteger(stalledPid) && stalledPid > 1, "must record stalled helper PID");
  t.after(() => {
    try {
      process.kill(stalledPid, "SIGKILL");
    } catch {
      // Already terminated.
    }
  });
  const reapDeadline = Date.now() + 2000;
  let dead = false;
  while (Date.now() < reapDeadline) {
    try {
      process.kill(stalledPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        dead = true;
        break;
      }
      throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(dead, true, `stalled evidence-proof helper PID ${stalledPid} must terminate`);
  assert.equal(
    existsSync(survivedMarker),
    false,
    "stalled evidence-proof helper must be killed before its 15s stall finishes",
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const row = first(
    (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(row.verdict, "keep");
  assert.equal(row.reason, "ignored-inspection-failed");
  assert.equal(existsSync(f.target), true);
});

void test("WL-evidence-export-proof retire CLI anchors relative AGENT_EVIDENCE_ROOT_WITHIN against caller cwd", async (t) => {
  const f = evidenceRetireFixture(t);
  const proofFlags = [
    "--evidence-proof",
    "set",
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ];
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-726", reason: "durable proof", days: null });

  // Caller cwd is f.repo; f.storeRoot lives outside f.repo (sibling under f.root).
  // Relative "." must stay anchored to f.repo and MUST NOT widen to "/" in the helper.
  const dotOutside = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "." });
  assert.equal(dotOutside.status, 0, dotOutside.stdout + dotOutside.stderr);
  const dotOutsideRow = first(
    (JSON.parse(dotOutside.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(dotOutsideRow.verdict, "keep");
  assert.equal(dotOutsideRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Empty boundary must remain fail-closed rather than resolving to cwd.
  const emptyBoundary = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "" }, f.root);
  assert.equal(emptyBoundary.status, 0, emptyBoundary.stdout + emptyBoundary.stderr);
  const emptyRow = first(
    (JSON.parse(emptyBoundary.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(emptyRow.verdict, "keep");
  assert.equal(emptyRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // Symlink + ".." must keep physical kernel resolution instead of lexical collapse to f.root.
  const otherDir = join(f.root, "other-boundary");
  const otherChild = join(otherDir, "child");
  mkdirSync(otherChild, { recursive: true, mode: 0o700 });
  symlinkSync(otherChild, join(f.root, "escape"));
  const symlinkEscape = f.runRetireCli(
    proofFlags,
    { AGENT_EVIDENCE_ROOT_WITHIN: "escape/.." },
    f.root,
  );
  assert.equal(symlinkEscape.status, 0, symlinkEscape.stdout + symlinkEscape.stderr);
  const symlinkRow = first(
    (JSON.parse(symlinkEscape.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(symlinkRow.verdict, "keep");
  assert.equal(symlinkRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);

  // When caller cwd is f.root (which contains f.storeRoot), relative "." allows the store and retires.
  const dotInside = f.runRetireCli(proofFlags, { AGENT_EVIDENCE_ROOT_WITHIN: "." }, f.root);
  assert.equal(dotInside.status, 0, dotInside.stdout + dotInside.stderr);
  const dotInsideRow = first(
    (JSON.parse(dotInside.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(dotInsideRow.verdict, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("WL-evidence-export-proof read-only proof helper creates no repo directories or markers on mismatch or missing marker", async (t) => {
  const f = evidenceRetireFixture(t);
  const snapshot = (dir: string) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).sort((a, b) => a.localeCompare(b));

  // Create a store containing ONLY repo A's marker; f.target belongs to repo B (f.repoStore.repo).
  const readonlyStore = join(f.root, "readonly-store");
  const repoAKey = "github.com/example/repo-a";
  assert.notEqual(repoAKey, f.repoStore.repo);
  const storeA = createEvidenceStore({
    root: readonlyStore,
    quotas: { diskHeadroomBytes: 0 },
  }).openRepo(repoAKey);
  const { runId, manifest } = await storeA.withDurableRun({ producer: "e2e" }, async ({ dir }) => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
  });
  const fileA = first(manifest.files);
  const beforeMismatch = snapshot(readonlyStore);

  // CLI retire with repo A against checkout belonging to repo B fails closed with zero store writes.
  const cliRes = f.runRetireCli([
    "--evidence-proof",
    "set",
    "--evidence-root",
    readonlyStore,
    "--evidence-repo",
    repoAKey,
  ]);
  assert.equal(cliRes.status, 0, cliRes.stdout + cliRes.stderr);
  const cliRow = first(
    (JSON.parse(cliRes.stdout) as { data: { verdict: string; reason: string }[] }).data,
  );
  assert.equal(cliRow.verdict, "keep");
  assert.equal(cliRow.reason, "evidence-export-proof");
  assert.equal(existsSync(f.target), true);
  assert.deepEqual(snapshot(readonlyStore), beforeMismatch);
  assert.equal(existsSync(join(readonlyStore, "v2", ...f.repoStore.repo.split("/"))), false);

  const callWorker = (payload: Record<string, unknown>) =>
    spawnSync(process.execPath, [cliPath, "--worktree-evidence-proof", JSON.stringify(payload)], {
      encoding: "utf8",
      env: { ...process.env, AGENT_EVIDENCE_ROOT_WITHIN: f.root },
    });

  // Direct worker findRefs with mismatched repo creates zero directories or markers.
  const mismatchWorker = callWorker({
    op: "findRefs",
    root: readonlyStore,
    repo: repoAKey,
    filter: { worktree: f.target, path: "evidence/a.txt" },
  });
  assert.equal(mismatchWorker.status, 0, mismatchWorker.stderr);
  assert.deepEqual(JSON.parse(mismatchWorker.stdout), { ok: false });
  assert.deepEqual(snapshot(readonlyStore), beforeMismatch);

  // Remove repo A's .repo.json marker; worker must fail closed without recreating it.
  const repoAMarker = join(readonlyStore, "v2", ...repoAKey.split("/"), ".repo.json");
  rmSync(repoAMarker);
  const withoutMarker = snapshot(readonlyStore);
  for (const payload of [
    {
      op: "findRefs",
      root: readonlyStore,
      repo: repoAKey,
      filter: { worktree: f.target, path: "evidence/a.txt" },
    },
    {
      op: "verifyRef",
      root: readonlyStore,
      repo: repoAKey,
      ref: {
        version: 1,
        repo: repoAKey,
        runId,
        path: fileA.path,
        sha256: fileA.sha256,
      },
    },
    {
      op: "verifyRun",
      root: readonlyStore,
      repo: repoAKey,
      runId,
    },
  ]) {
    const res = callWorker(payload);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: false });
  }
  assert.equal(existsSync(repoAMarker), false);
  assert.deepEqual(snapshot(readonlyStore), withoutMarker);

  // Missing store root must not be created by the worker.
  const missingStoreRoot = join(f.root, "missing-readonly-store");
  const missingRes = callWorker({
    op: "verifyRun",
    root: missingStoreRoot,
    repo: repoAKey,
    runId,
  });
  assert.equal(missingRes.status, 0, missingRes.stderr);
  assert.deepEqual(JSON.parse(missingRes.stdout), { ok: false });
  assert.equal(existsSync(missingStoreRoot), false);
});

void test("WL-evidence-export-proof retire CLI fails closed on helper oversized output, invalid JSON, and non-zero exit", async (t) => {
  const f = evidenceRetireFixture(t, {
    verify: "set-v2",
    timeoutSeconds: 10,
    maxMiB: 16,
  });
  const { runId } = await f.repoStore.putFiles({ producer: "e2e" }, [
    "evidence/a.txt",
    "evidence/b.txt",
  ]);
  await f.repoStore.pin({ runIds: [runId], ref: "pr-726", reason: "durable proof", days: null });

  const cases: ReadonlyArray<readonly [label: string, hookFile: string, body: string]> = [
    [
      "oversized",
      "helper-error-oversized.mjs",
      `
      const chunk = Buffer.alloc(1024 * 1024, 0x78);
      process.stdout.on("error", () => process.exit(0));
      for (let i = 0; i < 17; i++) {
        if (!process.stdout.write(chunk)) {
          await new Promise((r) => process.stdout.once("drain", r));
        }
      }
      process.exit(0);
      `,
    ],
    [
      "invalid-json",
      "helper-error-invalid-json.mjs",
      `
      writeSync(1, "{not-valid-json");
      process.exit(0);
      `,
    ],
    [
      "nonzero-exit",
      "helper-error-nonzero-exit.mjs",
      `
      process.exit(17);
      `,
    ],
  ];

  for (const [label, hookFile, body] of cases) {
    const hookPath = join(f.root, hookFile);
    const markerPath = join(f.root, `helper-error-${label}.marker`);
    writeFileSync(
      hookPath,
      `
      import { writeFileSync, writeSync } from "node:fs";
      if (process.argv.some((a) => String(a).includes('"op":"verifyRun"'))) {
        writeFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(label)});
        ${body}
      }
      `,
    );
    const res = f.runRetireCli(
      ["--evidence-root", f.storeRoot, "--evidence-repo", f.repoStore.repo],
      { NODE_OPTIONS: "--import " + hookPath },
    );
    assert.equal(existsSync(markerPath), true, `${label}: hook must have intercepted helper`);
    assert.equal(res.status, 0, label + ": " + res.stdout + res.stderr);
    const row = first(
      (JSON.parse(res.stdout) as { data: { verdict: string; reason: string }[] }).data,
    );
    assert.equal(row.verdict, "keep", label);
    assert.equal(row.reason, "evidence-export-proof", label);
    assert.equal(existsSync(f.target), true, label);
  }

  // Without injected helper errors, the same valid checkout retires cleanly.
  const okRes = f.runRetireCli([
    "--evidence-root",
    f.storeRoot,
    "--evidence-repo",
    f.repoStore.repo,
  ]);
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  const okRow = first((JSON.parse(okRes.stdout) as { data: { verdict: string }[] }).data);
  assert.equal(okRow.verdict, "retired");
  assert.equal(existsSync(f.target), false);
});

void test("internal --worktree-evidence-proof rejects malformed payloads and headSha", () => {
  for (const payload of [
    "",
    "not-json",
    "{}",
    JSON.stringify({
      op: "findRefs",
      root: "/tmp/store",
      repo: "github.com/a/b",
      filter: { worktree: "/tmp/wt", path: "a.txt", headSha: "a".repeat(40) },
    }),
  ]) {
    const res = spawnSync(
      process.execPath,
      [cliPath, "--worktree-evidence-proof", ...(payload === "" ? [] : [payload])],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 2, payload + ": " + res.stdout + res.stderr);
    assert.match(res.stderr, /^USAGE /u);
  }
});
