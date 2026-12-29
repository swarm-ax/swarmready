import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import {
  adminAdmissionKey,
  createLinuxAdmissionProvider,
  pathAdmissionKey,
} from "./src/worktree/admission.ts";
import {
  darwinFlag,
  decodeDarwinInspection,
  writeDarwinInspection,
} from "./src/worktree/darwin.ts";
import {
  gitProgram,
  requireProgram,
  shellProgram,
  withGitSelection,
} from "./src/worktree/git-program.ts";
import {
  adapter,
  ioFlag,
  nativeCloseOnExec,
  nativeLockFd,
  peerGitSnapshot,
  pinnedGitEnvironment,
  pinnedGitSettings,
  resolveFlock,
  superviseMutator,
  writeOutside,
} from "./src/worktree/git.ts";
import { peerGitFlag, writePeerGitSnapshot } from "./src/worktree/identity-worker.ts";
import {
  commitTerminalRecord,
  createDispatchRecord,
  dispatchRecordPath,
  readDispatchRecord,
  readTerminalRecord,
  terminalRecordPath,
  utf8PathBytes,
  writeDispatchRecord,
} from "./src/worktree/journal.ts";
import { closeOnExec, verifyLockDirectory } from "./src/worktree/lock-dir.ts";
import { platformSeams, missingSeam } from "./src/worktree/platform.ts";
import { createLinuxProcessMountProvider } from "./src/worktree/process-mount.ts";
import { captureCheckoutPins, reconcileJournalUnderAdmission } from "./src/worktree/recovery.ts";
import {
  computeClosePlanSha256,
  defaultRunReleaseHookCommand,
  executeReleaseHook,
  type ClosePlan,
} from "./src/worktree/release-hook.ts";
import { removeCandidate } from "./src/worktree/remove.ts";
import { defaultRunProfileCommand } from "./src/worktree/resource-profile.ts";
import { computeCheckoutId, type ResourceOwnerRecord } from "./src/worktree/resource-registry.ts";
import { loadSetupConfig } from "./src/worktree/setup-config.ts";
import { createLinuxStallWitness } from "./src/worktree/stall-witness.ts";
import {
  superviseProcess,
  superviseProcessResult,
  type SuperviseOptions,
} from "./src/worktree/supervise-process.ts";
import { readUserRetireConfig } from "./src/worktree/user-config.ts";
import { runWithWitnessContext } from "./src/worktree/witness-context.ts";

const [mode = "", fixture = "", marker = "", group = ""] = process.argv.slice(2);
if (mode !== darwinFlag && mode !== ioFlag && mode !== peerGitFlag && !fixture.startsWith("/"))
  throw new Error("Pass an absolute fixture path.");

function requireResult(condition: boolean, name: string): void {
  if (!condition) throw new Error("Native POSIX transport: " + name);
}

function observe(args: string[], options?: SuperviseOptions, timeout = 2000) {
  return superviseProcess(
    shellProgram(),
    ["-c", 'exec "$@"', "fixture", fixture, ...args],
    timeout,
    undefined,
    options,
  );
}

function observeResult(args: string[], options?: SuperviseOptions, timeout = 2000) {
  return superviseProcessResult(
    shellProgram(),
    ["-c", 'exec "$@"', "fixture", fixture, ...args],
    timeout,
    undefined,
    options,
  );
}

function mutate(args: string[], timeoutMs = 2000, lockFds?: readonly number[]) {
  return superviseMutator(shellProgram(), ["-c", 'exec "$@"', "fixture", fixture, ...args], {
    cwd: "/",
    env: {},
    timeoutMs,
    ...(lockFds === undefined ? {} : { lockFds }),
  });
}

async function cleanMutatorExit(expectedOk = true): Promise<void> {
  const result = await mutate(["ok"]);
  requireResult(
    result.ok === expectedOk && result.exitCode === 0 && !result.timedOut && !result.groupSurvived,
    "clean mutator exit: " + JSON.stringify(result),
  );
}

async function step7(root: string, head: string, action: string): Promise<void> {
  const repo = join(root, "repo");
  const common = join(repo, ".git");
  const target = join(root, "topic");
  const admin = join(common, "worktrees", "topic");
  const journalDir = join(root, "journal");
  const admission = createLinuxAdmissionProvider({ lockDir: join(root, "locks") });
  const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
  const hold = await admission.acquire(keys, "exclusive", performance.now() + 5000);
  if (hold === undefined) throw new Error("Expected admission for the Step 7 fixture.");
  const commonBytes = utf8PathBytes(common);
  const targetBytes = utf8PathBytes(target);
  const adminBytes = utf8PathBytes(admin);
  const marker = dispatchRecordPath(journalDir, commonBytes, targetBytes);
  try {
    if (action === "reconcile") {
      requireResult(
        readDispatchRecord(marker).status === "ok",
        "read durable dispatch after restart",
      );
      const result = await reconcileJournalUnderAdmission({
        repo,
        commonBytes,
        canonicalTargetBytes: targetBytes,
        liveAdminBytes: adminBytes,
        registered: true,
        admission,
        hold,
        journalDir,
      });
      requireResult(result.outcome === "aborted" && !existsSync(marker), JSON.stringify(result));
      return;
    }
    const observed = await captureCheckoutPins(targetBytes, adminBytes);
    if (!observed.ok) throw new Error("Could not pin Step 7 checkout: " + observed.reason);
    const dispatchRecord = createDispatchRecord({
      commonBytes,
      canonicalTargetBytes: targetBytes,
      rawTargetBytes: targetBytes,
      canonicalAdminBytes: adminBytes,
      branch: null,
      headOid: head,
      pins: observed.pins,
      lockFiles: admission.lockPaths(hold),
    });
    requireResult(
      writeDispatchRecord(journalDir, dispatchRecord).ok,
      "persist dispatch before Git",
    );
    if (action === "dispatch") return;

    const processMount = createLinuxProcessMountProvider();
    const baselineMountTable = processMount.readMountSnapshot();
    const result = await withGitSelection(() =>
      removeCandidate({
        repo,
        common,
        program: requireProgram(gitProgram()),
        payload: {
          cwd: common,
          argv: [
            ...pinnedGitSettings,
            "-C",
            common,
            "--git-dir=" + common,
            "worktree",
            "remove",
            "--",
            target,
          ],
          env: pinnedGitEnvironment(),
          lockFds: admission.mutatorFds(hold),
          canonicalTarget: target,
          canonicalAdmin: admin,
          headOid: head,
          branch: null,
          attemptId: dispatchRecord.attemptId,
        },
        dispatchRecord,
        baselineMountTable,
        admission,
        hold,
        processMount,
        journalDir,
        retryCommand: "swarmready worktree retire",
      }),
    );
    const terminal = action === "remove" ? "completed" : "aborted";
    requireResult(
      action === "remove"
        ? result.ok && !existsSync(target)
        : !result.ok && result.branch === 1 && existsSync(target),
      JSON.stringify(result),
    );
    requireResult(
      !existsSync(marker) &&
        readTerminalRecord(
          terminalRecordPath(journalDir, commonBytes, targetBytes, terminal),
          terminal,
        ).status === "ok",
      "persist terminal record and retire dispatch",
    );
    requireResult(!(await admission.verifyHeld(hold)), "release the candidate admission hold");
  } finally {
    await admission.release(hold);
  }
}

async function configuredLaunches(root: string, exe: string): Promise<void> {
  const cwd = join(root, "checkout");
  const repoCommon = join(root, "repo", ".git");
  const adminDir = join(repoCommon, "worktrees", "checkout");
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(adminDir, { recursive: true, mode: 0o700 });
  const identity = { projectId: "fixture", repoCommon, canonicalTarget: cwd, adminDir };
  const ownerRecord: ResourceOwnerRecord = {
    version: 1,
    projectId: identity.projectId,
    checkoutId: computeCheckoutId(cwd, repoCommon),
    repoCommon,
    canonicalTarget: cwd,
    adminDir,
    slot: 1,
    ports: { api: 4001 },
    configDigest: "a".repeat(64),
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  const plan: ClosePlan = { ownerTarget: cwd, steps: [{ id: "stop" }] };
  const planSha256 = computeClosePlanSha256(plan);
  const commands = {
    releaseRetry: "swarmready worktree retire --retry-release",
    inspectResource: "swarmready worktree resource inspect",
  };
  requireResult(process.env.PATH !== undefined && process.env.PATH !== "", "test a sanitized PATH");
  const path = process.env.PATH ?? "";
  const env: NodeJS.ProcessEnv = { PATH: path, AMBIENT_SECRET: "omit" };
  const runConfigured = (command: readonly [string, ...string[]], veto = false) =>
    executeReleaseHook({
      identity,
      ownerRecord,
      plan,
      expectedPlanSha256: planSha256,
      commands,
      env,
      preserveVolumes: false,
      beforeSpawn: () => !veto,
      hook: {
        outputFormat: "json",
        timeoutMs: 5000,
        command,
      },
    });
  const runHook = (reply: string, veto = false) =>
    runConfigured(
      [
        "/bin/sh",
        "-c",
        'test "${AMBIENT_SECRET-unset}" = unset && test "${SWARMREADY_WITNESS_LOCK-unset}" = unset && ' +
          'test "$LC_ALL" = C && /bin/cat > "$1" && printf %s "$2"',
        "hook",
        veto ? "vetoed" : "request",
        reply,
      ],
      veto,
    );
  const reply = JSON.stringify({
    schema: 1,
    planSha256,
    status: "released",
    steps: [{ id: "stop", status: "completed" }],
    remainingStepIds: [],
  });
  const released = await runHook(reply);
  requireResult(released.ok && !released.retainOwnerRecord, JSON.stringify(released));
  const exact = await runHook(reply.padEnd(65536, " "));
  requireResult(exact.ok && !exact.retainOwnerRecord, "accept 64 KiB of valid hook stdout");
  const request = {
    schema: 1 as const,
    repoCommon,
    canonicalTarget: cwd,
    adminDir,
    planSha256,
    preserveVolumes: false,
    outstandingStepIds: ["stop"],
  };
  const requestFile = join(cwd, "request");
  requireResult(
    readFileSync(requestFile, "utf8") === JSON.stringify(request) + "\n" &&
      (statSync(requestFile).mode & 0o777) === 0o600,
    "pass the exact private request in the configured cwd with umask 077",
  );
  const vetoed = await runHook(reply, true);
  requireResult(
    vetoed.retainOwnerRecord && !vetoed.ok && !existsSync(join(cwd, "vetoed")),
    "veto before configured spawn",
  );
  const declined = await runHook(
    JSON.stringify({
      schema: 1,
      planSha256,
      status: "retryable-failure",
      steps: [{ id: "stop", status: "blocked" }],
      remainingStepIds: ["stop"],
      retryable: true,
    }),
  );
  requireResult(declined.retainOwnerRecord && !declined.ok, "keep the owner on hook retry");
  const floodStart = performance.now();
  for (const args of [["group", join(root, "overflow"), "overflow"], ["overflow-ongoing"]]) {
    const overflow = await runConfigured([exe, ...args]);
    requireResult(
      overflow.retainOwnerRecord && !overflow.ok && overflow.reason === "release-plan-invalid",
      "fail closed with an overflow receipt: " + JSON.stringify(overflow),
    );
  }
  requireResult(
    performance.now() - floodStart < 3000,
    "stop overflow group before the hook timeout",
  );
  const failedFlood = await runConfigured([exe, "overflow-exit"]);
  requireResult(
    !failedFlood.ok && failedFlood.reason === "release-failed",
    "keep a real nonzero exit on oversize output",
  );
  const early = await defaultRunReleaseHookCommand({
    command: ["/bin/sh", "-c", "exec 0<&-; printf {}"],
    cwd,
    env: { PATH: path },
    timeoutMs: 5000,
    request,
    requestJson: "x".repeat(512 * 1024),
    monotonic: () => performance.now(),
  });
  requireResult(!early.ok, "refuse a partial stdin write even after exit 0");
  const profile = await defaultRunProfileCommand({
    command: [
      "/bin/sh",
      "-c",
      'test "$SWARMREADY_TEST_PROFILE" = exact && test "${SWARMREADY_WITNESS_LOCK-unset}" = unset && ' +
        'test "${AMBIENT_SECRET-unset}" = unset && ! read -r ignored && printf ok > profile',
    ],
    cwd,
    env: { PATH: path, SWARMREADY_TEST_PROFILE: "exact", SWARMREADY_WITNESS_LOCK: "never" },
    timeoutMs: 5000,
    slot: 1,
    ports: {},
    monotonic: () => performance.now(),
  });
  requireResult(
    profile.ok &&
      readFileSync(join(cwd, "profile"), "utf8") === "ok" &&
      (statSync(join(cwd, "profile")).mode & 0o777) === 0o600,
    "run the configured profile in its checkout with filtered env and EOF",
  );
}

async function configuredWitness(exe: string, root: string): Promise<void> {
  const file = join(root, "witness.lock");
  const flock = requireProgram(resolveFlock());
  const digest = "a".repeat(64);
  const result = await runWithWitnessContext(
    {
      scope: "fixture",
      prepareHelper: () =>
        Promise.resolve({
          action: "launch",
          launch: { program: flock, args: ["-n", "-F", "--", file], file },
        }),
      finishHelper: () => Promise.resolve(),
    },
    () =>
      defaultRunReleaseHookCommand({
        command: [exe, "hook-witness", join(root, "hook"), file],
        cwd: root,
        timeoutMs: 7000,
        monotonic: () => performance.now(),
        env: {
          PATH: process.env.PATH ?? "",
          SWARMREADY_TEST_PRIVATE: "fixture-environment-token",
          SWARMREADY_WITNESS_LOCK: "omit",
        },
        request: {
          schema: 1,
          repoCommon: root,
          canonicalTarget: root,
          adminDir: root,
          planSha256: digest,
          preserveVolumes: false,
          outstandingStepIds: [],
        },
        requestJson: "x".repeat(512 * 1024),
      }),
  );
  requireResult(result.ok && result.stdout.toString() === "{}", "return clean witness hook stdout");
}

if (mode === darwinFlag) {
  writeDarwinInspection(process.argv.slice(3));
} else if (mode === ioFlag) {
  writeOutside(process.argv.slice(3));
} else if (mode === peerGitFlag) {
  writePeerGitSnapshot(process.argv.slice(3));
} else if (mode === "peer-snapshot") {
  const paths = process.argv.slice(4).map((hex) => Buffer.from(hex, "hex"));
  try {
    console.log(JSON.stringify(await peerGitSnapshot(paths)));
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Incomplete peer .git snapshot") throw error;
    console.log("incomplete peer snapshot");
  }
} else if (mode === "round-trip") {
  const binary = Buffer.from([0, 255, 65, 128, 0]);
  for (const input of [binary, Buffer.alloc(0)]) {
    const output = await observe(["copy"], { input, rejectStderr: true });
    requireResult(output?.toString("hex") === input.toString("hex"), "binary or empty stdin");
  }
  for (const mode of ["closed-stdin", "short-stdin"])
    requireResult(
      (await observe([mode], { input: Buffer.alloc(512 * 1024) })) === undefined,
      "early stdin close",
    );
  const strictErr = await observeResult(["noise"], { rejectStderr: true });
  requireResult(
    !strictErr.ok && strictErr.kind === "failed",
    "strict stderr rejects one byte as non-timeout failure",
  );
  requireResult((await observe(["noise"]))?.length === 0, "allow diagnostic stderr");
  requireResult(
    (await observe(["ok"], { rejectStderr: true }))?.length === 0,
    "strict stderr accepts clean EOF",
  );
  const missingResult = await observeResult(["missing"]);
  const invalidArgResult = await superviseProcessResult(shellProgram(), ["bad\0argument"]);
  requireResult(
    !missingResult.ok &&
      missingResult.kind === "failed" &&
      !invalidArgResult.ok &&
      invalidArgResult.kind === "failed",
    "failed exec or invalid argument is non-timeout failure",
  );
} else if (mode === "bounds") {
  const limit = 16 * 1024 * 1024;
  const output = await observe(["emit", String(limit)], {}, 5000);
  requireResult(
    output?.length === limit && output[0] === 97 && output[limit - 1] === 97,
    "accept exactly 16 MiB",
  );
  requireResult(
    (await observe(["emit", String(limit + 1)], {}, 5000)) === undefined,
    "refuse 16 MiB plus one byte",
  );
} else if (mode === "group") {
  const timeout = group === "deadline" ? 200 : group === "signal" ? 15000 : 5000;
  if (group === "escaped" || group === "adapter") {
    let rejected = false;
    try {
      await adapter(
        shellProgram(),
        ["-c", 'exec "$@"', "fixture", fixture, "group", marker, group],
        timeout,
      );
    } catch (error) {
      rejected = error instanceof Error && error.message.includes("Inspection failed");
    }
    requireResult(rejected, "refuse an incomplete adapter response");
  } else {
    const result = await observeResult(["group", marker, group], { rejectStderr: true }, timeout);
    requireResult(
      !result.ok && result.kind === (group === "deadline" ? "timeout" : "failed"),
      "refuse a surviving process group",
    );
  }
} else if (mode === "mutator") {
  for (const fd of [0, 2147483647]) {
    const invalid = await mutate(["ok"], 2000, [fd]);
    requireResult(!invalid.ok && !invalid.groupSurvived, "refuse invalid admission FDs");
  }
  await cleanMutatorExit();
  const failed = await mutate(["noisy"]);
  const expected = Buffer.alloc(65536);
  for (let i = 0; i < expected.length; ++i) expected[i] = (81920 - expected.length + i) % 251;
  requireResult(
    !failed.ok &&
      failed.exitCode === 7 &&
      !failed.groupSurvived &&
      failed.stderrTail === expected.toString(),
    "drain noisy mutator and keep the exact stderr byte tail",
  );
  const signaled = await mutate(["mutator-signal"]);
  requireResult(
    !signaled.ok &&
      signaled.exitCode === null &&
      signaled.signal === "SIGTERM" &&
      !signaled.groupSurvived,
    "preserve the actual exit signal",
  );
  const timedOut = await mutate(["mutator-timeout", marker], 1000);
  requireResult(
    !timedOut.ok &&
      timedOut.timedOut &&
      timedOut.signal === "SIGKILL" &&
      !timedOut.groupSurvived &&
      timedOut.stderrTail === expected.toString(),
    "keep tail pressure bounded and reap a timed-out group",
  );
} else if (mode === "mutator-clean") {
  requireResult(
    readFileSync("/proc/self/mountinfo", "latin1").includes(",hidepid=invisible"),
    "read the limited proc mount fixture",
  );
  await cleanMutatorExit(marker !== "reject-first-probe");
} else if (mode === "mutator-survivor") {
  const started = performance.now();
  const result = await mutate(["group", marker, "mutator"]);
  requireResult(
    !result.ok &&
      !result.timedOut &&
      result.exitCode === 0 &&
      result.groupSurvived &&
      performance.now() - started >= 180,
    "poll through grace after reaping the leader of a live group",
  );
} else if (mode === "mutator-admission") {
  if (process.platform === "linux")
    requireResult(
      readlinkSync("/proc/self/fd/30") === "/dev/null",
      "ambient FD reaches supervisor",
    );
  const seams = platformSeams();
  if (!seams.admission.supported) throw new Error("Expected native admission.");
  const lockDir = join(marker, "locks");
  const provider = seams.admission.create({
    lockDir,
    monotonic: () => performance.now(),
    now: Date.now,
  });
  const first = pathAdmissionKey("/", "/checkout");
  const second = adminAdmissionKey("/", "/admin");
  const hold = await provider.acquire([second, first], "exclusive", performance.now() + 5000);
  if (hold === undefined) throw new Error("Expected an exclusive admission hold.");
  const fds = provider.mutatorFds(hold);
  const paths = provider.lockPaths(hold);
  const other = openSync("/dev/null", constants.O_RDONLY | closeOnExec);
  try {
    requireResult(
      fds.length === 2 && fds.every(nativeCloseOnExec) && nativeCloseOnExec(other),
      "F_GETFD confirms actual close-on-exec flags on runtime-opened FDs",
    );
    requireResult(
      hold.keys[0]?.rank === 0 &&
        hold.keys[1]?.rank === 1 &&
        (await provider.verifyHeldExclusive?.(hold, [first, second])) === true &&
        (await seams.admission.probe([first, second], { lockDir, env: process.env })) === "busy",
      "verify sorted locks and independent contention",
    );
    const result = await mutate(["admission-child", join(marker, "admitted"), ...paths], 8000, fds);
    requireResult(fds.every(nativeCloseOnExec), "fork preserves the parent's flags");
    requireResult(result.ok, "admission fixture exits cleanly: " + JSON.stringify(result));
  } finally {
    closeSync(other);
    await provider.release(hold);
  }
} else if (mode === "mutator-hidden") {
  const provider = createLinuxAdmissionProvider({ lockDir: join(marker, "locks") });
  const keys = [pathAdmissionKey("/", "/checkout"), adminAdmissionKey("/", "/admin")];
  const hold = await provider.acquire(keys, "exclusive", performance.now() + 5000);
  if (hold === undefined) throw new Error("Expected admission for the hidden peer fixture.");
  try {
    const started = performance.now();
    const result = await mutate(
      ["group", join(marker, "hidden"), "mutator"],
      2000,
      provider.mutatorFds(hold),
    );
    requireResult(
      !result.ok &&
        !result.timedOut &&
        result.exitCode === 0 &&
        result.signal === null &&
        result.groupSurvived &&
        performance.now() - started >= 180,
      "reject a hidden survivor and wait through grace: " + JSON.stringify(result),
    );
  } finally {
    await provider.release(hold);
  }
} else if (mode === "step7") {
  await step7(fixture, marker, group);
} else if (mode === "configured") {
  await configuredLaunches(fixture, marker);
} else if (mode === "configured-witness") {
  await configuredWitness(fixture, marker);
} else if (mode === "protected-locks") {
  const lock = marker + ".lock-a";
  const witness = marker + ".lock-b";
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | closeOnExec;
  const first = openSync(lock, flags, 0o600);
  const second = openSync(witness, flags, 0o600);
  let probe = openSync(witness, constants.O_RDONLY | constants.O_NOFOLLOW | closeOnExec);
  try {
    requireResult(nativeLockFd(probe, lock, "shared") === "changed", "detect replaced lock");
    closeSync(probe);
    probe = openSync(witness, constants.O_RDONLY | constants.O_NOFOLLOW | closeOnExec);
    requireResult(
      nativeLockFd(probe, marker + ".missing", "shared") === "changed",
      "detect missing lock",
    );
    closeSync(probe);
    probe = openSync(witness, constants.O_RDONLY | constants.O_NOFOLLOW | closeOnExec);
    requireResult(nativeLockFd(first, lock, "exclusive") === "ok", "lock admission FD");
    requireResult(nativeLockFd(second, witness, "exclusive") === "ok", "lock active witness FD");
    requireResult(nativeLockFd(probe, witness, "shared") === "busy", "detect busy witness");
    requireResult(nativeLockFd(probe, witness + "\0extra", "shared") === "error", "reject NUL");
    await mutate(["admission-child", marker, lock, witness], 8000, [first, second]);
    throw new Error("Kill the supervisor after the protected child reports readiness.");
  } finally {
    closeSync(probe);
    closeSync(second);
    closeSync(first);
  }
} else if (mode === "child-primitives") {
  const setup = loadSetupConfig(fixture);
  requireResult(setup.ok && setup.config.projectId === "transport", "read setup configuration");
  const owner = await readUserRetireConfig({ configPath: marker, excludedRoots: [group] });
  requireResult(
    owner.status === "ok" && owner.darwinProcessVisibility === "same-uid-visible",
    "verify owner config",
  );
  if (process.platform === "darwin") {
    const inaccessible = await readUserRetireConfig({
      configPath: marker,
      excludedRoots: [group + ".missing"],
    });
    requireResult(inaccessible.status === "unknown", "reject unverifiable owner exclusion");
  }
  const fd = openSync(
    fixture,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | closeOnExec,
  );
  try {
    requireResult(nativeCloseOnExec(fd), "numeric open sets FD_CLOEXEC");
  } finally {
    closeSync(fd);
  }
  process.env.DYLD_SWARMREADY_FIXTURE = "fixture-value";
  process.env.SWARMREADY_FIXTURE = "fixture-value";
  const env = pinnedGitEnvironment();
  requireResult(env.DYLD_SWARMREADY_FIXTURE === undefined, "omit Darwin loader overrides");
  requireResult(env.SWARMREADY_FIXTURE === "fixture-value", "preserve ordinary environment");
} else if (mode === "native-witness") {
  const seams = platformSeams();
  const witnessDir = join(marker, "witness");
  if (!seams.stallWitness.supported) throw new Error("Expected a stall witness.");
  const witness =
    process.platform === "darwin"
      ? seams.stallWitness.create({ witnessDir })
      : createLinuxStallWitness({ witnessDir, flock: "native" });
  const output = await witness.wrapHelper("proc-global", () =>
    observe(["observe-witness", join(marker, "observer")], { rejectStderr: true }, 7000),
  );
  requireResult(
    output?.length === 0 && readdirSync(witnessDir).length === 0,
    "release the active witness",
  );
  const stalled = join(witnessDir, "stalled-proc-global-123-1-abcdef01.lock");
  const owner = openSync(
    stalled,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | closeOnExec,
    0o600,
  );
  try {
    requireResult(
      nativeLockFd(owner, stalled, "exclusive") === "ok" &&
        (await witness.probeStalled("proc-global")) === "stalled" &&
        existsSync(stalled),
      "refuse reuse while a stalled observer holds the witness",
    );
  } finally {
    closeSync(owner);
  }
  requireResult(
    (await witness.probeStalled("proc-global")) === "clear" && !existsSync(stalled),
    "clean up a stalled witness only after its last holder exits",
  );
  if (process.platform === "darwin") {
    if (missingSeam(seams) !== undefined || !seams.inspectDarwin)
      throw new Error("Expected all native Darwin retirement providers.");
    const checkout = join(marker, "checkout"),
      admin = join(marker, "admin");
    mkdirSync(checkout);
    mkdirSync(admin);
    requireResult(
      (await seams.inspectDarwin(witness, "strict", checkout, admin)) === undefined &&
        (await seams.inspectDarwin(witness, "same-uid-visible", checkout, undefined)) === undefined,
      "refuse missing consent or admin",
    );
    const allowed = (dir: string, excluded: string[]) =>
      verifyLockDirectory(dir, { darwinAdmission: true, excluded }).ok;
    requireResult(
      allowed(witnessDir, [checkout, admin]) &&
        !allowed(witnessDir, [marker]) &&
        !allowed(marker, [witnessDir]) &&
        !allowed(witnessDir, [witnessDir]) &&
        !allowed(witnessDir, [admin + "-missing"]) &&
        group.startsWith("/private/tmp/") &&
        !allowed(group, []),
      "accept disjoint lock anchors and reject overlap, unknown roots and the physical /tmp alias",
    );

    // The standalone fixture fixes only the PID list to this supervisor and
    // its child. The linked worker below still observes the full machine.
    const pair = async () => {
      const bytes = await witness.wrapHelper("proc-global", () =>
        observe(["inspect-pair", checkout, admin], { rejectStderr: true }),
      );
      return decodeDarwinInspection(bytes?.toString("hex") ?? "");
    };
    const busy = openSync(checkout, constants.O_RDONLY | constants.O_DIRECTORY | closeOnExec);
    try {
      const held = await pair();
      requireResult(
        held?.mount === "sample" && held.processStatus === "active" && held.vnode > 0,
        "detect the supervisor's live checkout descriptor: " + JSON.stringify(held),
      );
      const result = await seams.inspectDarwin(witness, "same-uid-visible", checkout, admin);
      requireResult(
        result !== undefined &&
          result.mount === "sample" &&
          result.processStatus !== "sample" &&
          result.processStatus !== "excluded-paths",
        "a visible open checkout or an incomplete process scan must veto retirement",
      );
    } finally {
      closeSync(busy);
    }
    const free = await pair();
    requireResult(
      free?.mount === "sample" &&
        free.processStatus === "sample" &&
        free.sameUid === 2 &&
        free.vnode > 0,
      "clear both processes after closing the checkout descriptor: " + JSON.stringify(free),
    );
    const cleared = await seams.inspectDarwin(witness, "same-uid-visible", checkout, admin);
    requireResult(
      cleared?.mount === "sample" && cleared.processStatus !== "active",
      "the observer must not match its own mount anchors: " + JSON.stringify(cleared),
    );
    requireResult(
      free !== undefined &&
        cleared !== undefined &&
        free.table === cleared.table &&
        free.anchors === cleared.anchors,
      "match APFS evidence across independent workers",
    );
    const journal = join(marker, "journal");
    const dirCheck = { darwinAdmission: true, excluded: [checkout, admin] };
    const pin = { dev: "1", ino: "2", birthtimeNs: "3" };
    const record = createDispatchRecord({
      commonBytes: utf8PathBytes(marker),
      canonicalTargetBytes: utf8PathBytes(checkout),
      rawTargetBytes: utf8PathBytes(checkout),
      canonicalAdminBytes: utf8PathBytes(admin),
      branch: null,
      headOid: "a".repeat(40),
      pins: { target: pin, admin: pin, gitFile: pin },
    });
    const dispatch = writeDispatchRecord(journal, record, dirCheck);
    if (!dispatch.ok) throw new Error(dispatch.detail);
    renameSync(admin, admin + "-old");
    const aborted = commitTerminalRecord(journal, record, "aborted", "Admin moved before launch.", {
      dirCheck,
    });
    requireResult(
      aborted.ok &&
        !existsSync(dispatch.path) &&
        readTerminalRecord(aborted.path, "aborted").status === "ok",
      "resolve the dispatch after the admin name disappears",
    );
    mkdirSync(admin);
    const replaced = await pair();
    requireResult(
      replaced?.mount === "sample" &&
        replaced.table === free?.table &&
        replaced.anchors !== free.anchors,
      "detect replacement despite two successful mount samples",
    );
    const missing = await seams.inspectDarwin(
      witness,
      "same-uid-visible",
      checkout,
      admin + "-missing",
    );
    requireResult(missing !== undefined && missing.mount !== "sample", "reject unverifiable admin");
  }
} else if (mode === "configured-platform") {
  requireResult(process.platform === "darwin", "run the platform boundary on Darwin");
  const output = await superviseProcess(shellProgram(), ["-c", "printf unexpected"], 2000, true, {
    configured: { cwd: "/", env: { LC_ALL: "C" } },
  });
  requireResult(output === undefined, "keep configured launches outside the Darwin shell");
} else if (mode === "adapter") {
  const parse = (data: string) =>
    adapter(shellProgram(), ["-c", 'printf %s "$1"', "fixture", data], 2000);
  requireResult(JSON.stringify(await parse("{}")) === "{}", "accept one JSON document");
  for (const data of ["{", "{}{}", "{} extra"]) {
    let rejected = false;
    try {
      await parse(data);
    } catch (error) {
      rejected = error instanceof SyntaxError;
    }
    requireResult(rejected, "reject an incomplete or additional JSON document");
  }
} else if (mode === "rapid") {
  const store = new AsyncLocalStorage<string>();
  const run = (tag: string) =>
    store.run(tag, async () => {
      for (let index = 0; index < 125; index++) {
        const output = await observe(["echo", tag], { rejectStderr: true });
        requireResult(output?.toString() === tag, "preserve each observer's bytes");
        requireResult(store.getStore() === tag, "preserve concurrent async context");
      }
    });
  await Promise.all([run("left"), run("right")]);
  requireResult(store.getStore() === undefined, "release async context");
} else {
  throw new Error("Select a POSIX transport probe.");
}
if (mode !== darwinFlag && mode !== ioFlag && mode !== peerGitFlag && mode !== "peer-snapshot")
  console.log(mode + " ok");
