import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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

void test("fingerprintFilePath places records outside source tree and separates checkouts", () => {
  const p1 = fingerprintFilePath("/repo/one", "/state/root");
  const p2 = fingerprintFilePath("/repo/two", "/state/root");
  assert.notEqual(p1, p2);
  assert.ok(p1.startsWith("/state/root/swarmready/worktree-setup-fingerprints/"));
  assert.ok(p1.endsWith(".json"));
  assert.equal(p1.startsWith("/repo/one"), false);

  const prevXdg = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = "/custom/xdg";
    assert.ok(
      fingerprintFilePath("/repo/one").startsWith(
        "/custom/xdg/swarmready/worktree-setup-fingerprints/",
      ),
    );
    delete process.env.XDG_STATE_HOME;
    assert.ok(
      fingerprintFilePath("/repo/one").startsWith(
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
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  const b = await computeSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["package.json", "pnpm-lock.yaml", "package.json"] },
    runToolchain: okToolchain,
  });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.digest, b.digest);
  assert.equal(a.allInstalledExist, true);

  const diffProject = await computeSetupFingerprint({
    projectId: "other",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(diffProject.ok, true);
  assert.notEqual(diffProject.digest, a.digest);

  const diffTool = await computeSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec,
    runToolchain: async () => ({ ok: true, stdout: "v26.16.0\n" }),
  });
  assert.equal(diffTool.ok, true);
  assert.notEqual(diffTool.digest, a.digest);

  writeFileSync(join(target, "pnpm-lock.yaml"), "lockfileVersion: 10\n");
  const diffInput = await computeSetupFingerprint({
    projectId: "demo",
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
    canonicalTarget: target,
    spec: { ...spec, inputs: ["../outside.txt"] },
    runToolchain: okToolchain,
  });
  assert.equal(escape.ok, false);
  assert.equal(escape.reason, "input-invalid");

  const symInput = await computeSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec: { ...spec, inputs: ["link-input"] },
    runToolchain: okToolchain,
  });
  assert.equal(symInput.ok, false);
  assert.equal(symInput.reason, "input-not-regular");

  const dirInput = await computeSetupFingerprint({
    projectId: "demo",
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
    canonicalTarget: target,
    spec: { ...spec, inputs: ["sym-parent/outside.txt"] },
    runToolchain: okToolchain,
  });
  assert.equal(parentRes.ok, false);
  assert.equal(parentRes.reason, "input-escape");

  const tooLarge = await computeSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    maxInputBytes: 4,
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, "input-too-large");

  const toolFail = await computeSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec,
    runToolchain: async () => ({ ok: false, stdout: "", detail: "boom" }),
  });
  assert.equal(toolFail.ok, false);
  assert.equal(toolFail.reason, "toolchain-failed");

  const toolBig = await computeSetupFingerprint({
    projectId: "demo",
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
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(before.ok, true);

  // Mid-install drift skips write.
  writeFileSync(join(target, "package.json"), '{"name":"mutated"}\n');
  const drifted = await writeStableSetupFingerprint({
    projectId: "demo",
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
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before,
  });
  assert.equal(written.updated, true);
  assert.equal(written.digest, before.digest);
  const fpPath = fingerprintFilePath(target, stateHome);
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
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(computed.ok, true);

  // Missing
  const missing = await checkSetupFingerprint({
    projectId: "demo",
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

  const fpPath = fingerprintFilePath(target, stateHome);
  mkdirSync(dirname(fpPath), { recursive: true, mode: 0o700 });
  chmodSync(dirname(dirname(fpPath)), 0o700);
  chmodSync(dirname(fpPath), 0o700);

  // Corrupt JSON
  writeFileSync(fpPath, "{bad json", { mode: 0o600 });
  chmodSync(fpPath, 0o600);
  const corrupt = await checkSetupFingerprint({
    projectId: "demo",
    canonicalTarget: target,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(corrupt.fresh, false);
  assert.equal(corrupt.reason, "fingerprint-corrupt");
  assert.equal(readFileSync(fpPath, "utf8"), "{bad json");

  // Extra key / forbidden key
  writeFileSync(
    fpPath,
    `{"version":1,"projectId":"demo","canonicalTarget":${JSON.stringify(target)},"digest":${JSON.stringify(computed.digest)},"extra":true}`,
    { mode: 0o600 },
  );
  const extra = await checkSetupFingerprint({
    projectId: "demo",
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
      version: 1,
      projectId: "demo",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );
  chmodSync(fpPath, 0o644);
  const badMode = await checkSetupFingerprint({
    projectId: "demo",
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
      version: 1,
      projectId: "demo",
      canonicalTarget: target,
      digest: computed.digest,
    }),
    { mode: 0o600 },
  );
  symlinkSync(decoy, fpPath);
  const symRes = await checkSetupFingerprint({
    projectId: "demo",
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
    canonicalTarget: targetA,
    spec,
    runToolchain: okToolchain,
  });
  assert.equal(beforeA.ok, true);
  const writtenA = await writeStableSetupFingerprint({
    projectId: "demo",
    canonicalTarget: targetA,
    spec,
    runToolchain: okToolchain,
    stateHome,
    before: beforeA,
  });
  assert.equal(writtenA.updated, true);

  const checkB = await checkSetupFingerprint({
    projectId: "demo",
    canonicalTarget: targetB,
    spec,
    runToolchain: okToolchain,
    stateHome,
  });
  assert.equal(checkB.fresh, false);
  assert.equal(checkB.reason, "fingerprint-missing");
});
