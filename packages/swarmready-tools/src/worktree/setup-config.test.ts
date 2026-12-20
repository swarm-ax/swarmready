import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { portsForSlot } from "./resource-slots.ts";
import {
  excludeOverlapsPath,
  loadSetupConfig,
  matchesExclude,
  parseSetupConfig,
  sanitizeDiagnostic,
  setupCommandMaxLength,
  setupConfigVersion,
  validateExcludePattern,
  validateSafeRelativePath,
} from "./setup-config.ts";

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

const baseCommands = {
  setup: "swarmready worktree setup --config /etc/wt.json",
  allocateRetry: "swarmready worktree resource --config /etc/wt.json",
  inspectResource: "swarmready worktree resource --inspect --config /etc/wt.json",
  applyProfileAfterStop: "swarmready worktree resource --apply --config /etc/wt.json",
  releaseRetry: "swarmready worktree retire --config /etc/wt.json",
};

function siblingAConfig(): Record<string, unknown> {
  return {
    version: 1,
    projectId: "sample-a",
    exclude: [".worktree/records"],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
        cwd: ".",
        timeoutMs: 120000,
        phase: "install",
        retry: {
          onTokens: ["ERR_PNPM_META_FETCH_FAIL", "ENOENT"],
          withoutArgs: ["--prefer-offline"],
          maxRetries: 1,
        },
        fingerprint: {
          inputs: ["pnpm-lock.yaml", "package.json"],
          toolchainCommands: [["node", "--version"]],
          installedPaths: ["node_modules"],
        },
      },
      {
        kind: "copy",
        id: "copy-env",
        from: "primary",
        paths: [".env.local", "apps/web/.env.local"],
        existing: "overwrite",
        missing: "fail",
      },
    ],
    profile: {
      allocate: "on-demand",
      projectId: "sample-a",
      slotCount: 800,
      ports: [
        { name: "app", base: 3000 },
        { name: "db", base: 5400 },
      ],
      sharedReservedSlots: [0],
      cachePath: ".worktree/profile.json",
      command: ["node", "scripts/profile.js"],
      timeoutMs: 30000,
    },
    retire: {
      requiresStoppedServices: true,
      evidence: {
        verify: "sha256",
        timeoutSeconds: 60,
        maxMiB: 256,
      },
      releaseHook: {
        command: ["node", "scripts/release.js"],
        outputFormat: "json",
        timeoutMs: 60000,
      },
      preserveVolumesDefault: true,
      onFailure: "keep-worktree",
      removeCheckoutAfter: "recheck",
      reconciliationGraceSeconds: 300,
    },
    commands: { ...baseCommands },
  };
}

function siblingBConfig(): Record<string, unknown> {
  return {
    version: 1,
    projectId: "sample-b",
    exclude: [".state/records", "logs/*.lease"],
    steps: [
      {
        kind: "command",
        id: "install",
        command: ["pnpm", "install", "--frozen-lockfile"],
        timeoutMs: 120000,
        phase: "install",
        retry: {
          onAnyNonZero: true,
          replaceArgs: ["--offline"],
          maxRetries: 1,
        },
      },
      {
        kind: "copy",
        id: "copy-local",
        from: "primary",
        paths: [".env.development.local"],
        existing: "preserve",
        missing: "skip",
      },
      {
        kind: "merge",
        id: "merge-state",
        from: "primary",
        sourceDir: ".state",
        targetDir: ".state",
        missing: "skip",
        fileMode: 0o600,
        dirMode: 0o700,
        symlinks: "preserve",
        exclude: [".state/records"],
      },
    ],
    retire: {
      requiresStoppedServices: false,
      releaseHook: {
        command: ["node", "scripts/close-plan.js"],
        outputFormat: "json",
        timeoutMs: 45000,
      },
      onFailure: "keep-worktree",
      removeCheckoutAfter: "recheck",
    },
    commands: { ...baseCommands },
  };
}

void test("accepts both sibling-style sample configs (overwrite+profile and preserve+merge)", () => {
  assert.equal(setupConfigVersion, 1);

  const a = parseSetupConfig(siblingAConfig());
  assert.equal(a.ok, true);
  assert.equal(a.config.version, 1);
  assert.equal(a.config.projectId, "sample-a");
  assert.equal(a.config.steps.length, 2);
  assert.equal(a.config.profile?.slotCount, 800);
  assert.equal(a.config.retire?.preserveVolumesDefault, true);

  const b = parseSetupConfig(siblingBConfig());
  assert.equal(b.ok, true);
  assert.equal(b.config.projectId, "sample-b");
  assert.equal(b.config.profile, undefined);
  assert.equal(b.config.steps.length, 3);
  assert.equal(b.config.steps[2]?.kind, "merge");
});

void test("WL-setup-file-policy rejects omitted or invalid existing and missing policies with no default", () => {
  const missingExisting = siblingAConfig();
  const copyA = (missingExisting.steps as Record<string, unknown>[])[1] as Record<string, unknown>;
  delete copyA.existing;
  const r1 = parseSetupConfig(missingExisting);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, "WORKTREE_CONFIG");
  assert.equal(r1.reason, "setup-config-invalid");
  assert.match(r1.detail, /existing.*no default/iu);
  assert.ok(r1.next.length > 0);

  const missingMissing = siblingAConfig();
  const copyB = (missingMissing.steps as Record<string, unknown>[])[1] as Record<string, unknown>;
  delete copyB.missing;
  const r2 = parseSetupConfig(missingMissing);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, "WORKTREE_CONFIG");
  assert.match(r2.detail, /missing.*no default/iu);

  const badExisting = siblingAConfig();
  ((badExisting.steps as Record<string, unknown>[])[1] as Record<string, unknown>).existing =
    "replace";
  assert.equal(parseSetupConfig(badExisting).ok, false);

  const missingMergePolicy = siblingBConfig();
  const merge = (missingMergePolicy.steps as Record<string, unknown>[])[2] as Record<
    string,
    unknown
  >;
  delete merge.missing;
  const r3 = parseSetupConfig(missingMergePolicy);
  assert.equal(r3.ok, false);
  assert.equal(r3.code, "WORKTREE_CONFIG");
  assert.match(r3.detail, /missing.*no default/iu);
});

void test("WL-setup-exclusions rejects overlapping exclude vs copy and merge paths", () => {
  // Exact match on copy path
  const exactCopy = siblingAConfig();
  ((exactCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    ".worktree/records",
  ];
  const r1 = parseSetupConfig(exactCopy);
  assert.equal(r1.ok, false);
  assert.match(r1.detail, /overlaps excluded pattern/iu);

  // Copy path inside excluded directory
  const nestedCopy = siblingAConfig();
  ((nestedCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    ".worktree/records/lease.json",
  ];
  assert.equal(parseSetupConfig(nestedCopy).ok, false);

  // Copy path containing an excluded directory
  const parentCopy = siblingAConfig();
  ((parentCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    ".worktree",
  ];
  assert.equal(parseSetupConfig(parentCopy).ok, false);

  // Glob exclusion on copy path
  const globCopy = siblingBConfig();
  ((globCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    "logs/app.lease",
  ];
  assert.equal(parseSetupConfig(globCopy).ok, false);

  // Step-level exclude overlapping copy path
  const stepExCopy = siblingAConfig();
  ((stepExCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).exclude = [
    ".env.local",
  ];
  assert.equal(parseSetupConfig(stepExCopy).ok, false);

  // Merge sourceDir equal to excluded dir
  const mergeSrcEx = siblingBConfig();
  ((mergeSrcEx.steps as Record<string, unknown>[])[2] as Record<string, unknown>).sourceDir =
    ".state/records";
  assert.equal(parseSetupConfig(mergeSrcEx).ok, false);

  // Merge targetDir inside excluded dir
  const mergeDstEx = siblingBConfig();
  ((mergeDstEx.steps as Record<string, unknown>[])[2] as Record<string, unknown>).targetDir =
    ".state/records/sub";
  assert.equal(parseSetupConfig(mergeDstEx).ok, false);

  // Helper checks
  assert.equal(matchesExclude(".state/records/lease.json", [".state/records"]), true);
  assert.equal(matchesExclude("logs/a/b.lease", ["logs/*.lease"]), true);
  assert.equal(matchesExclude("other/file", [".state/records"]), false);
  assert.equal(excludeOverlapsPath(".state", [".state/records"], "merge"), undefined);
  assert.equal(excludeOverlapsPath(".state", [".state/records"], "copy"), ".state/records");

  // F1: glob exclude strictly nested under a copy path
  assert.equal(
    excludeOverlapsPath(".worktree", [".worktree/*.lease"], "copy"),
    ".worktree/*.lease",
  );
  const globUnderCopy = siblingAConfig();
  globUnderCopy.exclude = [".worktree/*.lease"];
  ((globUnderCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    ".worktree",
  ];
  const rGlobUnderCopy = parseSetupConfig(globUnderCopy);
  assert.equal(rGlobUnderCopy.ok, false);
  assert.match(rGlobUnderCopy.detail, /overlaps excluded pattern/iu);

  // F4 (R4): glob exclude matching a parent directory prefix of a copy path
  assert.equal(excludeOverlapsPath("foo.records/lease.json", ["*.records"], "copy"), "*.records");
  const globPrefixCopy = siblingAConfig();
  globPrefixCopy.exclude = ["*.records"];
  ((globPrefixCopy.steps as Record<string, unknown>[])[1] as Record<string, unknown>).paths = [
    "foo.records/lease.json",
  ];
  const rGlobPrefix = parseSetupConfig(globPrefixCopy);
  assert.equal(rGlobPrefix.ok, false);
  assert.match(rGlobPrefix.detail, /overlaps excluded pattern/iu);
});

void test("rejects unknown keys, invalid paths, invalid retry/profile/retire fields, and prototype keys", () => {
  // Unknown root key
  const unknownRoot = { ...siblingAConfig(), extra: true };
  const rUnknown = parseSetupConfig(unknownRoot);
  assert.equal(rUnknown.ok, false);
  assert.match(rUnknown.detail, /unknown key extra/iu);

  // Unknown nested key
  const unknownStep = siblingAConfig();
  ((unknownStep.steps as Record<string, unknown>[])[1] as Record<string, unknown>).bogus = 1;
  assert.equal(parseSetupConfig(unknownStep).ok, false);

  // Wrong version
  assert.equal(parseSetupConfig({ ...siblingAConfig(), version: 2 }).ok, false);

  // Duplicate step ids
  const dupId = siblingAConfig();
  ((dupId.steps as Record<string, unknown>[])[1] as Record<string, unknown>).id = "install";
  assert.equal(parseSetupConfig(dupId).ok, false);

  // Retry mutual exclusion and missing trigger
  const bothRetry = siblingAConfig();
  const cmdStep = (bothRetry.steps as Record<string, unknown>[])[0] as Record<string, unknown>;
  cmdStep.retry = { onTokens: ["ERR"], onAnyNonZero: true, maxRetries: 1 };
  assert.equal(parseSetupConfig(bothRetry).ok, false);

  const noTrigger = siblingAConfig();
  ((noTrigger.steps as Record<string, unknown>[])[0] as Record<string, unknown>).retry = {
    withoutArgs: ["--prefer-offline"],
    maxRetries: 1,
  };
  assert.equal(parseSetupConfig(noTrigger).ok, false);

  const twoRetries = siblingAConfig();
  ((twoRetries.steps as Record<string, unknown>[])[0] as Record<string, unknown>).retry = {
    onAnyNonZero: true,
    maxRetries: 2,
  };
  assert.equal(parseSetupConfig(twoRetries).ok, false);

  // Invalid path shapes
  for (const badPath of [
    "",
    "/abs/path",
    "a/../b",
    "..",
    ".",
    "a//b",
    "a/",
    ".git/config",
    "sub/.git/HEAD",
    "a\0b",
    "a\nb",
    "a\\b",
  ]) {
    assert.equal(validateSafeRelativePath(badPath), false, JSON.stringify(badPath));
  }
  assert.equal(validateSafeRelativePath(".", true), true);
  assert.equal(validateExcludePattern("/abs"), false);
  assert.equal(validateExcludePattern("a/../b"), false);
  assert.equal(validateExcludePattern("logs/*.lease"), true);

  // Profile port overflow and reserved slot out of bounds
  const portOverflow = siblingAConfig();
  ((portOverflow.profile as Record<string, unknown>).ports as Record<string, unknown>[])[0] = {
    name: "app",
    base: 65500,
  };
  assert.equal(parseSetupConfig(portOverflow).ok, false);

  const badSlot = siblingAConfig();
  (badSlot.profile as Record<string, unknown>).sharedReservedSlots = [800];
  assert.equal(parseSetupConfig(badSlot).ok, false);

  // F2: profile.projectId must match config.projectId
  const mismatchProject = siblingAConfig();
  (mismatchProject.profile as Record<string, unknown>).projectId = "other-project";
  const rMismatch = parseSetupConfig(mismatchProject);
  assert.equal(rMismatch.ok, false);
  assert.match(rMismatch.detail, /projectId.*match/iu);

  // Flat port allocations must be pairwise disjoint.
  const overlapPorts = siblingAConfig();
  (overlapPorts.profile as Record<string, unknown>).slotCount = 100;
  (overlapPorts.profile as Record<string, unknown>).ports = [
    { name: "app", base: 3000 },
    { name: "api", base: 3050 },
  ];
  const rOverlap = parseSetupConfig(overlapPorts);
  assert.equal(rOverlap.ok, false);
  assert.match(rOverlap.detail, /overlap/iu);

  const touchPorts = siblingAConfig();
  (touchPorts.profile as Record<string, unknown>).slotCount = 100;
  (touchPorts.profile as Record<string, unknown>).ports = [
    { name: "app", base: 3000 },
    { name: "api", base: 3099 },
  ];
  assert.equal(parseSetupConfig(touchPorts).ok, false);

  const adjacentPorts = siblingAConfig();
  (adjacentPorts.profile as Record<string, unknown>).slotCount = 100;
  (adjacentPorts.profile as Record<string, unknown>).ports = [
    { name: "app", base: 3000 },
    { name: "api", base: 3100 },
  ];
  assert.equal(parseSetupConfig(adjacentPorts).ok, true);

  // Merge mode restrictions
  const badMode = siblingBConfig();
  ((badMode.steps as Record<string, unknown>[])[2] as Record<string, unknown>).fileMode = 0o644;
  assert.equal(parseSetupConfig(badMode).ok, false);

  // Prototype pollution via JSON.parse (__proto__, constructor, prototype)
  const protoJson = JSON.parse(
    '{"__proto__":{"polluted":true},' + JSON.stringify(siblingAConfig()).slice(1),
  ) as unknown;
  const rProto = parseSetupConfig(protoJson);
  assert.equal(rProto.ok, false);
  assert.match(rProto.detail, /forbidden key __proto__/iu);

  const nestedCtor = JSON.parse(
    JSON.stringify(siblingAConfig()).replace(
      '"projectId":"sample-a"',
      '"projectId":"sample-a","constructor":{}',
    ),
  ) as unknown;
  assert.equal(parseSetupConfig(nestedCtor).ok, false);

  const nestedProtoProp = JSON.parse(
    JSON.stringify(siblingAConfig()).replace('"from":"primary"', '"from":"primary","prototype":{}'),
  ) as unknown;
  assert.equal(parseSetupConfig(nestedProtoProp).ok, false);
});

function parseProfilePorts(ports: readonly Record<string, unknown>[]) {
  const config = siblingAConfig();
  (config.profile as Record<string, unknown>).ports = ports;
  return parseSetupConfig(config);
}

void test("strided profile ports are unique across 800 slots", () => {
  // The bases differ by 333, which is a multiple of neither stride.
  for (const stride of [40, 33]) {
    const parsed = parseProfilePorts([
      { name: "app", base: 3000, stride },
      { name: "api", base: 3333, stride },
    ]);
    assert.equal(parsed.ok, true);
    const profile = parsed.config.profile;
    assert.ok(profile);
    const assigned = new Set<number>();
    for (let slot = 0; slot < profile.slotCount; slot++) {
      const ports = portsForSlot(profile.ports, slot);
      assert.deepEqual(ports, { app: 3000 + slot * stride, api: 3333 + slot * stride });
      for (const port of Object.values(ports)) assigned.add(port);
    }
    assert.equal(assigned.size, 1600);
  }
});

void test("profile port collisions identify both names and slots", () => {
  const equalStrides = parseProfilePorts([
    { name: "app", base: 3000, stride: 33 },
    { name: "api", base: 3330, stride: 33 },
  ]);
  assert.equal(equalStrides.ok, false);
  assert.match(equalStrides.detail, /api, slot 0.*app \(slot 10\).*port 3330/u);

  const mixedStrides = parseProfilePorts([
    { name: "app", base: 3000, stride: 40 },
    { name: "api", base: 3333, stride: 9 },
  ]);
  assert.equal(mixedStrides.ok, false);
  assert.match(mixedStrides.detail, /api, slot 3.*app \(slot 9\).*port 3360/u);
});

void test("profile ports reject invalid strides and assignments above 65535", () => {
  for (const stride of [0, -1, 1.5, "40"]) {
    const parsed = parseProfilePorts([{ name: "app", base: 3000, stride }]);
    assert.equal(parsed.ok, false);
    assert.match(parsed.detail, /stride must be a positive integer/u);
  }

  const overflow = parseProfilePorts([{ name: "app", base: 3219, stride: 78 }]);
  assert.equal(overflow.ok, false);
  assert.match(overflow.detail, /port 65541 to slot 799.*1\.\.65535/u);
  assert.equal(parseProfilePorts([{ name: "app", base: 3213, stride: 78 }]).ok, true);
});

void test("sanitizes userinfo and control characters from diagnostics", () => {
  const dirty = "bad\nkey\thttps://user:secret@localhost/repo.git";
  const clean = sanitizeDiagnostic(dirty);
  assert.ok(!clean.includes("secret"));
  assert.ok(!clean.includes("\n"));
  assert.ok(!clean.includes("\t"));
  assert.match(clean, /<redacted-url>/u);

  const withUserinfoCmd = siblingAConfig();
  (withUserinfoCmd.commands as Record<string, unknown>).setup =
    "git clone https://token@localhost/org/repo.git";
  const res = parseSetupConfig(withUserinfoCmd);
  assert.equal(res.ok, false);
  assert.ok(!res.detail.includes("token"));

  // Regression: urlWithUserinfo must stay linear on long scheme-like prefixes (no O(n^2) backtracking).
  const longSanitized = sanitizeDiagnostic("a".repeat(200_000) + " https://u:p@h");
  assert.ok(!longSanitized.includes("u:p"));
  assert.match(longSanitized, /<redacted-url>/u);

  // Regression: hasUserinfo must stay linear on long colon runs after "://".
  const colonSanitized = sanitizeDiagnostic("://" + ":".repeat(200_000));
  assert.ok(colonSanitized.startsWith("://"));

  // ANSI escape sequences are stripped before returning diagnostics (X8).
  const ansiClean = sanitizeDiagnostic("\u001b[31mbad\u001b[0m value");
  assert.equal(ansiClean, "bad value");
});

void test("loadSetupConfig rejects symlink, directory, oversize, writable, hardlink, malformed JSON, and invalid UTF-8", (t) => {
  const dir = makeTempDir(t, "setup-cfg-test-");

  // Valid regular file
  const validPath = join(dir, "valid.json");
  writeFileSync(validPath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  const ok = loadSetupConfig(validPath);
  assert.equal(ok.ok, true);

  // Relative path
  assert.equal(loadSetupConfig("relative.json").ok, false);

  // Missing file
  assert.equal(loadSetupConfig(join(dir, "missing.json")).ok, false);

  // Directory
  const subDir = join(dir, "dir.json");
  mkdirSync(subDir, { mode: 0o700 });
  assert.equal(loadSetupConfig(subDir).ok, false);

  // Symlink
  const linkPath = join(dir, "link.json");
  symlinkSync(validPath, linkPath);
  const rLink = loadSetupConfig(linkPath);
  assert.equal(rLink.ok, false);
  assert.match(rLink.detail, /regular file/iu);

  // Oversize
  const bigPath = join(dir, "big.json");
  writeFileSync(bigPath, " ".repeat(2048), { mode: 0o600 });
  const rBig = loadSetupConfig(bigPath, { maxBytes: 1024 });
  assert.equal(rBig.ok, false);
  assert.match(rBig.detail, /exceeds 1024 bytes/iu);

  // Group-writable (0664, as Git checks out regular non-executable files under a umask such as 0002)
  const groupWritablePath = join(dir, "group-writable.json");
  writeFileSync(groupWritablePath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  chmodSync(groupWritablePath, 0o664);
  const rGroupWritable = loadSetupConfig(groupWritablePath);
  assert.equal(rGroupWritable.ok, false);
  assert.equal(rGroupWritable.code, "WORKTREE_CONFIG");
  assert.equal(rGroupWritable.reason, "setup-config-invalid");
  assert.match(
    rGroupWritable.detail,
    /^setup config must not be group-writable or world-writable \(mode 0664; under a umask such as 0002, Git checks out regular non-executable files as 0664\)\. Run chmod 0600 .+ or chmod go-w .+\.$/u,
  );
  assert.match(rGroupWritable.detail, /chmod 0600 /u);
  assert.match(rGroupWritable.detail, /chmod go-w /u);

  // World-writable (0666)
  const writablePath = join(dir, "writable.json");
  writeFileSync(writablePath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  chmodSync(writablePath, 0o666);
  const rWritable = loadSetupConfig(writablePath);
  assert.equal(rWritable.ok, false);
  assert.equal(rWritable.code, "WORKTREE_CONFIG");
  assert.match(rWritable.detail, /mode 0666/u);
  assert.match(rWritable.detail, /chmod 0600 /u);
  assert.match(rWritable.detail, /chmod go-w /u);

  // Writable config with trailing space: fall back to generic --config wording
  const trailingSpacePath = join(dir, "trailing.json ");
  writeFileSync(trailingSpacePath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  chmodSync(trailingSpacePath, 0o664);
  const rTrailingSpace = loadSetupConfig(trailingSpacePath);
  assert.equal(rTrailingSpace.ok, false);
  assert.equal(rTrailingSpace.code, "WORKTREE_CONFIG");
  assert.match(
    rTrailingSpace.detail,
    /Run chmod 0600 <path> or chmod go-w <path> on the file passed to --config\.$/u,
  );
  assert.ok(!rTrailingSpace.detail.includes(trailingSpacePath.trim()));

  // Writable config with synthetic URL userinfo: never leak credentials or interpolate redacted path
  const userinfoDir = join(dir, "http:", "user:s3cret@localhost");
  mkdirSync(userinfoDir, { recursive: true });
  writeFileSync(join(userinfoDir, "config.json"), JSON.stringify(siblingAConfig()), {
    mode: 0o600,
  });
  chmodSync(join(userinfoDir, "config.json"), 0o664);
  const userinfoFile = `${dir}/http://user:s3cret@localhost/config.json`;
  const rUserinfo = loadSetupConfig(userinfoFile);
  assert.equal(rUserinfo.ok, false);
  assert.equal(rUserinfo.code, "WORKTREE_CONFIG");
  assert.match(
    rUserinfo.detail,
    /Run chmod 0600 <path> or chmod go-w <path> on the file passed to --config\.$/u,
  );
  assert.ok(!rUserinfo.detail.includes("s3cret"));
  assert.ok(!rUserinfo.detail.includes("<redacted"));

  // Writable config with U+2028 / U+2029 line/paragraph separators: generic wording, single-line output
  for (const sep of ["\u2028", "\u2029"]) {
    const sepPath = join(dir, `sep${sep}config.json`);
    writeFileSync(sepPath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
    chmodSync(sepPath, 0o664);
    const rSep = loadSetupConfig(sepPath);
    assert.equal(rSep.ok, false);
    assert.equal(rSep.code, "WORKTREE_CONFIG");
    assert.match(
      rSep.detail,
      /Run chmod 0600 <path> or chmod go-w <path> on the file passed to --config\.$/u,
    );
    assert.doesNotMatch(rSep.detail, /[\r\n\u2028\u2029]/u);
    assert.doesNotMatch(rSep.next, /[\r\n\u2028\u2029]/u);
  }

  // Writable config with single quote: properly POSIX-quoted
  const quotedPath = join(dir, "it's-config.json");
  writeFileSync(quotedPath, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  chmodSync(quotedPath, 0o664);
  const rQuoted = loadSetupConfig(quotedPath);
  assert.equal(rQuoted.ok, false);
  assert.equal(rQuoted.code, "WORKTREE_CONFIG");
  const expectedQuoted = "'" + quotedPath.replaceAll("'", "'\\''") + "'";
  assert.ok(
    rQuoted.detail.includes(`Run chmod 0600 ${expectedQuoted} or chmod go-w ${expectedQuoted}.`),
    `expected POSIX-quoted path in detail, got: ${rQuoted.detail}`,
  );

  // Wrong expectedUid
  const rUid = loadSetupConfig(validPath, { expectedUid: (process.geteuid?.() ?? 0) + 1 });
  assert.equal(rUid.ok, false);
  assert.match(rUid.detail, /owned by the current user/iu);

  // Hardlink (nlink > 1)
  const hardA = join(dir, "hard-a.json");
  const hardB = join(dir, "hard-b.json");
  writeFileSync(hardA, JSON.stringify(siblingAConfig()), { mode: 0o600 });
  linkSync(hardA, hardB);
  const rHard = loadSetupConfig(hardA);
  assert.equal(rHard.ok, false);
  assert.match(rHard.detail, /safety check failed/iu);

  // Malformed JSON
  const badJson = join(dir, "bad.json");
  writeFileSync(badJson, "{not json", { mode: 0o600 });
  const rBadJson = loadSetupConfig(badJson);
  assert.equal(rBadJson.ok, false);
  assert.match(rBadJson.detail, /malformed JSON/iu);

  // Invalid UTF-8
  const badUtf8 = join(dir, "bad-utf8.json");
  writeFileSync(badUtf8, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), { mode: 0o600 });
  const rBadUtf8 = loadSetupConfig(badUtf8);
  assert.equal(rBadUtf8.ok, false);
  assert.match(rBadUtf8.detail, /invalid UTF-8/iu);
});

void test("W8-1: commands.repair is optional and validated identically to commands.setup", () => {
  // Omitted repair stays valid and undefined.
  const omitted = parseSetupConfig(siblingAConfig());
  assert.equal(omitted.ok, true);
  assert.equal(omitted.config.commands.repair, undefined);

  // Valid repair command is accepted and preserved.
  const withRepair = siblingAConfig();
  (withRepair.commands as Record<string, unknown>).repair =
    "swarmready worktree recover --config /etc/wt.json";
  const parsed = parseSetupConfig(withRepair);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.config.commands.repair, "swarmready worktree recover --config /etc/wt.json");

  // Rejects empty, whitespace-only, non-string, control chars, userinfo, and overlong values.
  for (const badRepair of [
    "",
    "   ",
    "\t ",
    null,
    123,
    ["swarmready"],
    "swarmready worktree recover\nrm -rf /",
    "git clone https://user:pass@host/repo.git",
    "x".repeat(setupCommandMaxLength + 1),
  ]) {
    const cfg = siblingAConfig();
    (cfg.commands as Record<string, unknown>).repair = badRepair;
    const res = parseSetupConfig(cfg);
    assert.equal(res.ok, false, "expected invalid repair: " + JSON.stringify(badRepair));
    assert.equal(res.code, "WORKTREE_CONFIG");
    assert.equal(res.reason, "setup-config-invalid");
  }
});

void test("retire.evidence accepts sha256 and set-v2 with optional bounds and rejects invalid values", () => {
  // Backwards-compatible sha256 stays valid.
  const sha = parseSetupConfig(siblingAConfig());
  assert.equal(sha.ok, true);
  assert.deepEqual(sha.config.retire?.evidence, {
    verify: "sha256",
    timeoutSeconds: 60,
    maxMiB: 256,
  });

  // Minimal set-v2 is valid with opt-in fields omitted (fail-closed defaults).
  const setMinimal = siblingAConfig();
  (setMinimal.retire as Record<string, unknown>).evidence = {
    verify: "set-v2",
    timeoutSeconds: 30,
    maxMiB: 128,
  };
  const parsedMin = parseSetupConfig(setMinimal);
  assert.equal(parsedMin.ok, true);
  assert.deepEqual(parsedMin.config.retire?.evidence, {
    verify: "set-v2",
    timeoutSeconds: 30,
    maxMiB: 128,
  });

  // Full set-v2 with explicit opt-in flags and maxEntries.
  const setFull = siblingAConfig();
  (setFull.retire as Record<string, unknown>).evidence = {
    verify: "set-v2",
    timeoutSeconds: 45,
    maxMiB: 512,
    allowMultipleRuns: true,
    maxEntries: 500,
    allowSensitivityOverride: false,
    requireChangeRequestLink: true,
  };
  const parsedFull = parseSetupConfig(setFull);
  assert.equal(parsedFull.ok, true);
  assert.deepEqual(parsedFull.config.retire?.evidence, {
    verify: "set-v2",
    timeoutSeconds: 45,
    maxMiB: 512,
    allowMultipleRuns: true,
    maxEntries: 500,
    allowSensitivityOverride: false,
    requireChangeRequestLink: true,
  });

  // Reject unknown verify values, unknown keys, bad bounds, and set-v2-only fields on sha256.
  for (const [label, evidence] of [
    ["unknown verify", { verify: "set-v1", timeoutSeconds: 60, maxMiB: 256 }],
    ["empty verify", { verify: "", timeoutSeconds: 60, maxMiB: 256 }],
    ["numeric verify", { verify: 2, timeoutSeconds: 60, maxMiB: 256 }],
    ["unknown key", { verify: "set-v2", timeoutSeconds: 60, maxMiB: 256, extra: true }],
    ["zero timeout", { verify: "set-v2", timeoutSeconds: 0, maxMiB: 256 }],
    ["zero maxMiB", { verify: "set-v2", timeoutSeconds: 60, maxMiB: 0 }],
    ["overflow maxMiB", { verify: "set-v2", timeoutSeconds: 60, maxMiB: 1e12 }],
    ["zero maxEntries", { verify: "set-v2", timeoutSeconds: 60, maxMiB: 256, maxEntries: 0 }],
    [
      "non-bool allowMultipleRuns",
      { verify: "set-v2", timeoutSeconds: 60, maxMiB: 256, allowMultipleRuns: "yes" },
    ],
    [
      "non-bool allowSensitivityOverride",
      { verify: "set-v2", timeoutSeconds: 60, maxMiB: 256, allowSensitivityOverride: 1 },
    ],
    [
      "non-bool requireChangeRequestLink",
      { verify: "set-v2", timeoutSeconds: 60, maxMiB: 256, requireChangeRequestLink: "true" },
    ],
    [
      "set-only field on sha256",
      { verify: "sha256", timeoutSeconds: 60, maxMiB: 256, requireChangeRequestLink: true },
    ],
    [
      "maxEntries on sha256",
      { verify: "sha256", timeoutSeconds: 60, maxMiB: 256, maxEntries: 100 },
    ],
  ] as const) {
    const cfg = siblingAConfig();
    (cfg.retire as Record<string, unknown>).evidence = evidence;
    const res = parseSetupConfig(cfg);
    assert.equal(res.ok, false, label);
    assert.equal(res.code, "WORKTREE_CONFIG");
  }
});
