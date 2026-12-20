import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { InstallFingerprintSpec } from "./setup-config.ts";
import {
  checkSetupFingerprint,
  computeSetupFingerprint,
  fingerprintFilePath,
  fingerprintMaxRecordBytes,
  writeStableSetupFingerprint,
  type ToolchainRunner,
} from "./setup-fingerprint.ts";

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const base =
    process.env.XDG_STATE_HOME !== undefined &&
    process.env.XDG_STATE_HOME !== "" &&
    !process.env.XDG_STATE_HOME.startsWith("/tmp")
      ? process.env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorkspace(t: { after: (fn: () => void) => void }): {
  root: string;
  target: string;
  stateHome: string;
  spec: InstallFingerprintSpec;
} {
  const root = makeTempDir(t, "w7-2a-fp-");
  const target = join(root, "checkout");
  const stateHome = join(root, "state");
  mkdirSync(join(target, "node_modules"), { recursive: true, mode: 0o700 });
  mkdirSync(stateHome, { mode: 0o700 });
  writeFileSync(join(target, "package.json"), '{"name":"demo"}\n');
  writeFileSync(join(target, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(target, "node_modules", ".ok"), "installed\n");
  const spec: InstallFingerprintSpec = {
    inputs: ["pnpm-lock.yaml", "package.json"],
    toolchainCommands: [["node", "-v"]],
    installedPaths: ["node_modules", "node_modules/.ok"],
  };
  return { root, target, stateHome, spec };
}

const okToolchain: ToolchainRunner = async () => ({
  ok: true,
  stdout: "v26.15.0\n",
});

function modeBits(path: string): number {
  return Number(lstatSync(path, { bigint: true }).mode & 0o777n);
}

void test("fingerprintFilePath places records outside source tree and separates checkouts and steps", () => {
  const p1 = fingerprintFilePath("/repo/one", "install-deps", "/state/root");
  const p2 = fingerprintFilePath("/repo/two", "install-deps", "/state/root");
  const p3 = fingerprintFilePath("/repo/one", "build-tools", "/state/root");
  assert.notEqual(p1, p2);
  assert.notEqual(p1, p3);
  assert.notEqual(p2, p3);
  assert.ok(p1.startsWith("/state/root/swarmready/worktree-setup-fingerprints/"));
  assert.ok(p1.endsWith(".json"));
  assert.equal(p1.startsWith("/repo/one"), false);

  // Similar prefixes and special valid step ID characters never collide.
  const specialIds = [
    "install",
    "install-deps",
    "install_deps",
    "install.deps",
    "Install",
    "a-b",
    "a_b",
    "a.b",
    "step1",
    "step10",
    "build/sub",
    "build:sub",
  ];
  const paths = new Set(
    specialIds.map((id) => fingerprintFilePath("/repo/one", id, "/state/root")),
  );
  assert.equal(paths.size, specialIds.length);
  for (const path of paths) {
    assert.match(
      path,
      /^\/state\/root\/swarmready\/worktree-setup-fingerprints\/[0-9a-f]{64}-[0-9a-f]{64}\.json$/,
    );
  }

  assert.throws(() => fingerprintFilePath("/repo/one", "", "/state/root"));
  assert.throws(() => fingerprintFilePath("/repo/one", "bad\nstep", "/state/root"));

  const prevXdg = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = "/custom/xdg";
    assert.ok(
      fingerprintFilePath("/repo/one", "install").startsWith(
        "/custom/xdg/swarmready/worktree-setup-fingerprints/",
      ),
    );
    delete process.env.XDG_STATE_HOME;
    assert.ok(
      fingerprintFilePath("/repo/one", "install").startsWith(
        join(homedir(), ".local", "state", "swarmready", "worktree-setup-fingerprints") + "/",
      ),
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  }
});

void test("computeSetupFingerprint is order-independent, deduplicates inputs, and detects changes", async (t) => {
  const { target, spec } = makeWorkspace(t);
  const a = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  const b = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["package.json", "pnpm-lock.yaml", "package.json"] },
    runToolchain: okToolchain,
  });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.digest, b.digest);
  assert.equal(a.allInstalledExist, true);

  const diffStep = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install-2",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(diffStep.ok, true);
  assert.notEqual(diffStep.digest, a.digest);

  const emptyStep = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(emptyStep.ok, false);
  assert.equal(emptyStep.reason, "invalid-options");

  const diffProject = await computeSetupFingerprint({
    projectId: "other",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(diffProject.ok, true);
  assert.notEqual(diffProject.digest, a.digest);

  const diffTool = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: async () => ({ ok: true, stdout: "v26.16.0\n" }),
  });
  assert.equal(diffTool.ok, true);
  assert.notEqual(diffTool.digest, a.digest);

  writeFileSync(join(target, "pnpm-lock.yaml"), "lockfileVersion: 10\n");
  const diffInput = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(diffInput.ok, true);
  assert.notEqual(diffInput.digest, a.digest);
});

void test("computeSetupFingerprint rejects escaping, symlinked, non-regular, oversize inputs and toolchain errors", async (t) => {
  const { root, target, spec } = makeWorkspace(t);
  const outsideFile = join(root, "outside.txt");
  writeFileSync(outsideFile, "OUT\n");
  symlinkSync(outsideFile, join(target, "link-input"));
  mkdirSync(join(target, "dir-input"), { mode: 0o700 });

  const escape = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["../outside.txt"] },
    runToolchain: okToolchain,
  });
  assert.equal(escape.ok, false);
  assert.equal(escape.reason, "input-invalid");

  const symInput = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["link-input"] },
    runToolchain: okToolchain,
  });
  assert.equal(symInput.ok, false);
  assert.equal(symInput.reason, "input-not-regular");

  const dirInput = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["dir-input"] },
    runToolchain: okToolchain,
  });
  assert.equal(dirInput.ok, false);
  assert.equal(dirInput.reason, "input-not-regular");

  const symParent = join(target, "sym-parent");
  symlinkSync(root, symParent);
  const parentRes = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["sym-parent/outside.txt"] },
    runToolchain: okToolchain,
  });
  assert.equal(parentRes.ok, false);
  assert.equal(parentRes.reason, "input-escape");

  const tooLarge = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    maxInputBytes: 4,
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, "input-too-large");

  const toolFail = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: async () => ({ ok: false, stdout: "", detail: "boom" }),
  });
  assert.equal(toolFail.ok, false);
  assert.equal(toolFail.reason, "toolchain-failed");

  const toolBig = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: async () => ({ ok: true, stdout: "x".repeat(32) }),
    maxToolchainOutputBytes: 8,
  });
  assert.equal(toolBig.ok, false);
  assert.equal(toolBig.reason, "toolchain-output-too-large");
});

void test("writeStableSetupFingerprint persists 0600 file in 0700 dir and skips drift or missing installedPaths", async (t) => {
  const { target, stateHome, spec } = makeWorkspace(t);
  const before = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(before.ok, true);

  // Mid-install drift skips write.
  writeFileSync(join(target, "package.json"), '{"name":"mutated"}\n');
  const drifted = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(drifted.updated, false);
  assert.equal(drifted.reason, "fingerprint-drifted");

  // Restore and write cleanly.
  writeFileSync(join(target, "package.json"), '{"name":"demo"}\n');
  const written = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(written.updated, true);
  assert.equal(written.digest, before.digest);
  const fpPath = fingerprintFilePath(target, "install", stateHome);
  assert.equal(written.path, fpPath);
  assert.equal(modeBits(fpPath), 0o600);
  assert.equal(modeBits(dirname(fpPath)), 0o700);
  assert.equal(modeBits(dirname(dirname(fpPath))), 0o700);
  assert.deepEqual(
    readdirSync(dirname(fpPath)).filter((f) => f.startsWith(".tmp-")),
    [],
  );

  const fresh = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.deepEqual(fresh, { fresh: true, digest: before.digest });

  // Missing installedPaths turns check stale and blocks write.
  rmSync(join(target, "node_modules", ".ok"));
  const staleMissing = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(staleMissing.fresh, false);
  assert.equal(staleMissing.reason, "installed-paths-missing");
  assert.deepEqual(staleMissing.missingInstalledPaths, ["node_modules/.ok"]);

  const writeMissing = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(writeMissing.updated, false);
  assert.equal(writeMissing.reason, "installed-paths-missing");
});

void test("checkSetupFingerprint rejects missing, corrupt, unsafe, hardlinked, symlinked, and invalid-uid records", async (t) => {
  const { root, target, stateHome, spec } = makeWorkspace(t);
  const computed = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(computed.ok, true);

  // Missing
  const missing = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(missing.fresh, false);
  assert.equal(missing.reason, "fingerprint-missing");

  // Invalid expectedUid (lesson from #666)
  for (const badUid of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
    const res = await checkSetupFingerprint({
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      spec,
      runToolchain: okToolchain,
      stateHome,
      expectedUid: badUid,
    });
    assert.equal(res.fresh, false);
    assert.equal(res.reason, "invalid-uid");
    const wres = await writeStableSetupFingerprint({
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      spec,
      runToolchain: okToolchain,
      stateHome,
      before: computed,
      expectedUid: badUid,
    });
    assert.equal(wres.updated, false);
    assert.equal(wres.reason, "invalid-uid");
  }

  const fpPath = fingerprintFilePath(target, "install", stateHome);
  mkdirSync(dirname(fpPath), { recursive: true, mode: 0o700 });
  chmodSync(dirname(dirname(fpPath)), 0o700);
  chmodSync(dirname(fpPath), 0o700);

  // Corrupt JSON
  writeFileSync(fpPath, "{bad json", { mode: 0o600 });
  chmodSync(fpPath, 0o600);
  const corrupt = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(corrupt.fresh, false);
  assert.equal(corrupt.reason, "fingerprint-corrupt");
  assert.equal(readFileSync(fpPath, "utf8"), "{bad json");

  // Legacy v1 record placed at the per-step path
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 1,
      projectId: "demo",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );
  const legacyAtPerStep = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(legacyAtPerStep.fresh, false);
  assert.equal(legacyAtPerStep.reason, "fingerprint-corrupt");

  // Extra key / forbidden key
  writeFileSync(
    fpPath,
    `{"version":2,"projectId":"demo","stepId":"install","canonicalTarget":${JSON.stringify(target)},"digest":${JSON.stringify(computed.digest)},"extra":true}`,
    { mode: 0o600 },
  );
  const extra = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(extra.fresh, false);
  assert.equal(extra.reason, "fingerprint-corrupt");

  // Writable / non-0600 mode
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 2,
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );
  chmodSync(fpPath, 0o644);
  const badMode = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(badMode.fresh, false);
  assert.equal(badMode.reason, "fingerprint-unsafe");

  // Hard link (nlink > 1)
  chmodSync(fpPath, 0o600);
  const hardAlias = join(root, "hard-alias.json");
  linkSync(fpPath, hardAlias);
  const hardRes = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(hardRes.fresh, false);
  assert.equal(hardRes.reason, "fingerprint-unsafe");
  rmSync(hardAlias);

  // Oversize file
  writeFileSync(fpPath, "a".repeat(fingerprintMaxRecordBytes + 1), { mode: 0o600 });
  const bigRes = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(bigRes.fresh, false);
  assert.equal(bigRes.reason, "fingerprint-unsafe");

  // Symlinked file
  rmSync(fpPath);
  const decoy = join(root, "decoy.json");
  writeFileSync(
    decoy,
    JSON.stringify({
      version: 2,
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );
  symlinkSync(decoy, fpPath);
  const symRes = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(symRes.fresh, false);
  assert.equal(symRes.reason, "fingerprint-unsafe");
});

void test("independent checkouts do not share fingerprint freshness", async (t) => {
  const { root, target: targetA, stateHome, spec } = makeWorkspace(t);
  const targetB = join(root, "checkout-b");
  mkdirSync(join(targetB, "node_modules"), { recursive: true, mode: 0o700 });
  writeFileSync(join(targetB, "package.json"), '{"name":"demo"}\n');
  writeFileSync(join(targetB, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(targetB, "node_modules", ".ok"), "installed\n");

  const beforeA = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: targetA,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(beforeA.ok, true);
  const writtenA = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: targetA,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before: beforeA,
  });
  assert.equal(writtenA.updated, true);

  const checkB = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: targetB,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(checkB.fresh, false);
  assert.equal(checkB.reason, "fingerprint-missing");
});

void test("legacy single-file <hash>.json is treated cleanly as unrecorded without crashing", async (t) => {
  const { target, stateHome, spec } = makeWorkspace(t);
  const computed = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(computed.ok, true);

  const fpDir = join(stateHome, "swarmready", "worktree-setup-fingerprints");
  mkdirSync(dirname(fpDir), { recursive: true, mode: 0o700 });
  mkdirSync(fpDir, { mode: 0o700 });
  chmodSync(dirname(fpDir), 0o700);
  chmodSync(fpDir, 0o700);

  const legacyHash = createHash("sha256").update(target, "utf8").digest("hex");
  const legacyPath = join(fpDir, legacyHash + ".json");
  writeFileSync(
    legacyPath,
    JSON.stringify({
      version: 1,
      projectId: "demo",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );

  const check = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(check.fresh, false);
  assert.equal(check.reason, "fingerprint-missing");
});

void test("installedPaths treats dangling symlink as missing and blocks fingerprint write (F2)", async (t) => {
  const { target, stateHome, spec } = makeWorkspace(t);
  const before = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(before.ok, true);

  // Replace installed path with a dangling symlink.
  rmSync(join(target, "node_modules", ".ok"));
  symlinkSync("/nonexistent-target-path", join(target, "node_modules", ".ok"));

  const after = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(after.ok, true);
  assert.equal(after.allInstalledExist, false);
  assert.deepEqual(after.missingInstalledPaths, ["node_modules/.ok"]);

  const check = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(check.fresh, false);
  assert.equal(check.reason, "installed-paths-missing");
  assert.deepEqual(check.missingInstalledPaths, ["node_modules/.ok"]);

  const write = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(write.updated, false);
  assert.equal(write.reason, "installed-paths-missing");

  // A valid final symlink (e.g. pnpm workspace link) still counts as installed.
  rmSync(join(target, "node_modules", ".ok"));
  writeFileSync(join(target, "node_modules", ".real-ok"), "installed\n");
  symlinkSync(".real-ok", join(target, "node_modules", ".ok"));
  const validLink = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(validLink.ok, true);
  assert.equal(validLink.allInstalledExist, true);
});

void test("computeSetupFingerprint length-prefixes hash fields and checks input parent fd containment (F8/F12)", async (t) => {
  const { root, target, spec } = makeWorkspace(t);

  // F8: Removing length prefixes makes these two toolchain sequences hash identical bytes.
  const twoCommands = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, toolchainCommands: [["c1"], ["c2"]] },
    runToolchain: async (cmd) => ({ ok: true, stdout: cmd[0] === "c1" ? "X" : "Y" }),
  });
  const oneColliding = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, toolchainCommands: [["c1"]] },
    runToolchain: async () => ({
      ok: true,
      stdout: "Xtoolchain-argc1toolchain-argc2toolchain-stdoutY",
    }),
  });
  assert.equal(twoCommands.ok, true);
  assert.equal(oneColliding.ok, true);
  assert.notEqual(twoCommands.digest, oneColliding.digest);

  // F12: Real input parent dir whose /proc/self/fd path escapes canonicalTarget must fail.
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(target, "sub"), { mode: 0o700 });
  writeFileSync(join(target, "sub", "lock.txt"), "LOCK\n");
  const parentEscape = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["sub/lock.txt"] },
    runToolchain: okToolchain,
    platform: "linux",
    readFdPath: (fd) => {
      const real = readlinkSync("/proc/self/fd/" + String(fd));
      return real === join(target, "sub") ? outside : real;
    },
  });
  assert.equal(parentEscape.ok, false);
  assert.equal(parentEscape.reason, "input-escape");
});

void test("checkSetupFingerprint rejects digest/projectId/stepId/target mismatches, bad dir modes, and wrong uid (F6/F16/F17)", async (t) => {
  const { target, stateHome, spec } = makeWorkspace(t);
  const before = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(before.ok, true);

  const written = await writeStableSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(written.updated, true);
  const fpPath = fingerprintFilePath(target, "install", stateHome);
  const fpDir = dirname(fpPath);
  const swarmDir = dirname(fpDir);

  // F16a: Changing an input after write must yield fingerprint-mismatch.
  writeFileSync(join(target, "package.json"), '{"name":"changed"}\n');
  const staleDigest = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(staleDigest.fresh, false);
  assert.equal(staleDigest.reason, "fingerprint-mismatch");
  writeFileSync(join(target, "package.json"), '{"name":"demo"}\n');

  // F16b: Mismatched projectId with same digest must yield fingerprint-mismatch.
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 2,
      projectId: "other-project",
      stepId: "install",
      canonicalTarget: target,
      digest: before.digest,
    }),
    { mode: 0o600 },
  );
  const wrongProject = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(wrongProject.fresh, false);
  assert.equal(wrongProject.reason, "fingerprint-mismatch");

  // Mismatched stepId with same digest must yield fingerprint-mismatch.
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 2,
      projectId: "demo",
      stepId: "other-step",
      canonicalTarget: target,
      digest: before.digest,
    }),
    { mode: 0o600 },
  );
  const wrongStep = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(wrongStep.fresh, false);
  assert.equal(wrongStep.reason, "fingerprint-mismatch");

  // F16c: Mismatched canonicalTarget with same digest must yield fingerprint-mismatch.
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 2,
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target + "-other",
      digest: before.digest,
    }),
    { mode: 0o600 },
  );
  const wrongTarget = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(wrongTarget.fresh, false);
  assert.equal(wrongTarget.reason, "fingerprint-mismatch");

  // Restore valid record.
  writeFileSync(
    fpPath,
    JSON.stringify({
      version: 2,
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      digest: before.digest,
    }),
    { mode: 0o600 },
  );

  // F17: Storage dir with group or other permission bits must fail as fingerprint-unsafe.
  for (const mode of [0o710, 0o705]) {
    chmodSync(fpDir, mode);
    const badDir = await checkSetupFingerprint({
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      spec,
      runToolchain: okToolchain,
      stateHome,
    });
    assert.equal(badDir.fresh, false);
    assert.equal(badDir.reason, "fingerprint-unsafe");
  }
  chmodSync(fpDir, 0o700);
  chmodSync(swarmDir, 0o755);
  const badParentDir = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(badParentDir.fresh, false);
  assert.equal(badParentDir.reason, "fingerprint-unsafe");
  chmodSync(swarmDir, 0o700);

  // F6 (best-effort without chown): mismatched expectedUid fails as fingerprint-unsafe.
  const wrongUid = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    expectedUid: (process.geteuid?.() ?? 0) + 1,
  });
  assert.equal(wrongUid.fresh, false);
  assert.equal(wrongUid.reason, "fingerprint-unsafe");

  const recovered = await checkSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.deepEqual(recovered, { fresh: true, digest: before.digest });
});

void test("#669 installedPaths supports pnpm-style intermediate symlinks, rejects dangling/cyclic/escaping links, and walks .. non-lexically", async (t) => {
  const { root, target, spec } = makeWorkspace(t);

  // pnpm-style: node_modules/pkg -> .pnpm/pkg@1.0.0/node_modules/pkg
  const realPkgDir = join(target, "node_modules", ".pnpm", "pkg@1.0.0", "node_modules", "pkg");
  mkdirSync(realPkgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(realPkgDir, "index.js"), "export default 1;\n");
  symlinkSync(".pnpm/pkg@1.0.0/node_modules/pkg", join(target, "node_modules", "pkg"));

  const pnpmOk = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, installedPaths: ["node_modules/pkg/index.js"] },
    runToolchain: okToolchain,
  });
  assert.equal(pnpmOk.ok, true);
  assert.equal(pnpmOk.allInstalledExist, true);

  // Intermediate dangling symlink -> missing.
  symlinkSync(".pnpm/missing@1.0.0/node_modules/missing", join(target, "node_modules", "dangling"));
  const dangling = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, installedPaths: ["node_modules/dangling/index.js"] },
    runToolchain: okToolchain,
  });
  assert.equal(dangling.ok, true);
  assert.equal(dangling.allInstalledExist, false);
  assert.deepEqual(dangling.missingInstalledPaths, ["node_modules/dangling/index.js"]);

  // Cyclic intermediate symlink -> missing.
  symlinkSync("cyc-b", join(target, "node_modules", "cyc-a"));
  symlinkSync("cyc-a", join(target, "node_modules", "cyc-b"));
  const cyclic = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, installedPaths: ["node_modules/cyc-a/index.js"] },
    runToolchain: okToolchain,
  });
  assert.equal(cyclic.ok, true);
  assert.equal(cyclic.allInstalledExist, false);

  // Escaping intermediate symlink (relative and absolute) -> missing.
  const outsideDir = join(root, "outside-pkg");
  mkdirSync(outsideDir, { mode: 0o700 });
  writeFileSync(join(outsideDir, "index.js"), "OUTSIDE\n");
  symlinkSync(outsideDir, join(target, "node_modules", "esc-abs"));
  symlinkSync("../../outside-pkg", join(target, "node_modules", "esc-rel"));
  for (const rel of ["node_modules/esc-abs/index.js", "node_modules/esc-rel/index.js"]) {
    const escaped = await computeSetupFingerprint({
      projectId: "demo",
      stepId: "install",
      canonicalTarget: target,
      spec: { ...spec, installedPaths: [rel] },
      runToolchain: okToolchain,
    });
    assert.equal(escaped.ok, true);
    assert.equal(escaped.allInstalledExist, false, rel + " must fail containment");
  }

  // Non-lexical .. after a symlink: link -> real/sub, file exists at real/only-real.txt
  // and NOT at root/only-real.txt.
  // Also create root/only-root.txt (NOT in real/) so lexical resolution would falsely return true.
  mkdirSync(join(target, "real", "sub"), { recursive: true, mode: 0o700 });
  writeFileSync(join(target, "real", "only-real.txt"), "REAL\n");
  writeFileSync(join(target, "only-root.txt"), "ROOT\n");
  symlinkSync("real/sub", join(target, "link"));
  // Wait: validateSafeRelativePath forbids literal ".." in relPath, so put ".." inside a symlink target:
  symlinkSync("link/../only-real.txt", join(target, "via-real"));
  symlinkSync("link/../only-root.txt", join(target, "via-root-lexical"));

  const realRes = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, installedPaths: ["via-real"] },
    runToolchain: okToolchain,
  });
  assert.equal(realRes.ok, true);
  assert.equal(realRes.allInstalledExist, true);

  const lexRes = await computeSetupFingerprint({
    projectId: "demo",
    stepId: "install",
    canonicalTarget: target,
    spec: { ...spec, installedPaths: ["via-root-lexical"] },
    runToolchain: okToolchain,
  });
  assert.equal(lexRes.ok, true);
  assert.equal(lexRes.allInstalledExist, false);
});
