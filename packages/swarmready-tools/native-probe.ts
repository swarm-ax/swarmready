import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  composePolicies,
  createCoreSensitivityPolicy,
  createSensitivityPolicy,
} from "./src/evidence/guard/index.ts";
import { pruneEntry } from "./src/evidence/prune-entry.ts";
import {
  atomicWrite,
  fingerprint,
  gitContext,
  hostId,
  ownerAlive,
  currentOwner,
  reserveReceipt,
  runId,
  sweepReceipts,
  sweepTemporaries,
  ToolError,
  withMaintenanceLock,
} from "./src/shared/index.ts";
import {
  allowedMedia,
  databaseUris,
  databaseUriWindows,
  paths,
  signatures,
} from "./src/test/guard-fixtures.ts";
import { shellProgram } from "./src/worktree/git-program.ts";
import { processObservation, scanFlag, writeProcessScan } from "./src/worktree/observation.ts";
import { superviseProcess } from "./src/worktree/supervise-process.ts";

function fractionalMapTotal(factor: number): number {
  let total = 0;
  for (const label of ["a", "b"]) {
    const weights = new Map<string, number>([[label, 1.29]]);
    // Use Map.values() to preserve the fraction in this division.
    // https://github.com/vercel-labs/scriptc/issues/5798
    for (const weight of weights.values()) total += weight / factor;
  }
  return total;
}

// Check the sensitivity guard with the same tables as the Node tests.
function probeGuard(): void {
  const guard = composePolicies(
    createCoreSensitivityPolicy(),
    createSensitivityPolicy({
      pathRules: [],
      contentRules: [{ id: "probe.marker", matches: (window) => window.includes("custom marker") }],
    }),
  );

  for (const [ruleId, positive, negative] of paths) {
    const decision = guard.inspectPath(positive);
    if (decision.ok || decision.ruleId !== ruleId || !guard.inspectPath(negative).ok)
      throw new Error("Check native sensitivity path rule " + ruleId + " on " + positive + ".");
  }

  for (const [ruleId, positive, negative, atStart] of signatures) {
    const inspector = guard.inspector("artifact");
    if (!atStart) inspector.update(Buffer.alloc(16 * 1024 - 1, 32));
    const signature = Buffer.from(positive, "latin1");
    inspector.update(signature.subarray(0, 1));
    inspector.update(signature.subarray(1));
    const decision = inspector.finish();
    const allowed = guard.inspector("artifact");
    allowed.update(Buffer.from(negative, "latin1"));
    if (decision.ok || decision.ruleId !== ruleId || !allowed.finish().ok)
      throw new Error(
        "Check native sensitivity content rule " + ruleId + " on " + JSON.stringify(positive) + ".",
      );
  }

  for (const [expected, uri] of databaseUris) {
    const inspector = guard.inspector("uri.log");
    const bytes = Buffer.from(uri, "latin1");
    inspector.update(Buffer.alloc(16 * 1024 - bytes.length + 1, 32));
    inspector.update(bytes.subarray(0, bytes.length - 1));
    inspector.update(bytes.subarray(bytes.length - 1));
    const result = inspector.finish();
    if (expected === "accept" ? !result.ok : result.ok || result.ruleId !== "content.database-uri")
      throw new Error("Check native database URI decision for " + JSON.stringify(uri) + ".");
  }

  for (const [name, chunks, expected] of databaseUriWindows()) {
    const inspector = guard.inspector("uri.log");
    for (const chunk of chunks) inspector.update(chunk);
    const result = inspector.finish();
    if (expected === "accept" ? !result.ok : result.ok || result.ruleId !== "content.database-uri")
      throw new Error("Check native database URI window decision for " + name + ".");
  }

  for (const [extension, header] of allowedMedia) {
    const media = guard.inspector("visual." + extension);
    media.update(Buffer.from(header, "latin1"));
    if (!media.finish().ok) throw new Error("Allow native media header " + extension + ".");
  }

  const marker = guard.inspector("notes");
  marker.update(Buffer.from("custom marker"));
  const markerDecision = marker.finish();
  if (markerDecision.ok || markerDecision.ruleId !== "probe.marker")
    throw new Error("Check native consumer sensitivity rules.");

  const archive = guard.inspector("archive");
  archive.update(Buffer.from([0xfd, 0x37]));
  const rejection = archive.update(Buffer.from([0x7a, 0x58, 0x5a, 0x00]));
  if (!rejection || rejection.ruleId !== "content.archive.xz")
    throw new Error("Check early native sensitivity refusal.");
}

// Modes: <root> exercises the runtime; contend <lock> expects LOCK_BUSY;
// hold <lock> <ready> <release> keeps the lock until <release> exists.
const [mode = "", lock = "", ready = "", release = ""] = process.argv.slice(2);
if (mode === "fractional-map") console.log(fractionalMapTotal(2));
else if (mode === scanFlag) {
  // Native inventory keeps at the Node-only identity gate. Exercise the
  // supervised scan independently, with the CLI's re-entry protocol.
  await writeProcessScan(process.argv.slice(3));
} else if (mode === "observer-fds") {
  // Keep both result files open through the second spawn. Only fd 1 may
  // refer to a result, even when both launches use the same executable.
  const list = () =>
    superviseProcess(shellProgram(), ["-c", "exec ls -l /proc/self/fd"], 2000, true);
  const paths = new Set<string>();
  for (const output of await Promise.all([list(), list()])) {
    const results = output
      ?.toString()
      .split("\n")
      .filter((line) => line.includes("/dev/shm/swarmready-"));
    if (results?.length !== 1 || results[0]?.includes(" 1 -> ") !== true)
      throw new Error("Pass only the observer's own result as stdout.");
    paths.add(results[0].slice(results[0].indexOf(" 1 -> ") + 6));
  }
  if (paths.size !== 2) throw new Error("Use a separate result file for each observer.");
} else if (mode === "supervise-native-group") {
  if (!lock) throw new Error("Pass a non-empty scratch directory for supervise-native-group.");
  const trackedPids = new Set<number>();
  function killTracked(pid: number): void {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  function procStat(pid: number): { parent: number; group: number } | undefined {
    try {
      const raw = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
      const end = raw.lastIndexOf(") ");
      if (end === -1) return undefined;
      const fields = raw.slice(end + 2).split(" ");
      if (fields[0] !== "Z" && fields[0] !== "X")
        return { parent: Number(fields[1]), group: Number(fields[2]) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH") throw error;
    }
    return undefined;
  }
  async function waitGone(pids: number[], label: string): Promise<void> {
    const end = performance.now() + 1000;
    while (pids.some((pid) => procStat(pid) !== undefined) && performance.now() < end)
      await delay(10);
    const survivors = pids.filter((pid) => procStat(pid) !== undefined);
    if (survivors.length > 0) {
      for (const pid of survivors) killTracked(pid);
      throw new Error(label + ": " + survivors.join(","));
    }
    for (const pid of pids) trackedPids.delete(pid);
  }
  const work = mkdtempSync(join(lock, "group-"));
  try {
    const script = join(work, "block");
    writeFileSync(script, 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1"\nexec sleep 15\n');
    const deadlineReady = join(work, "deadline-ready");
    const pending = superviseProcess(
      shellProgram(),
      ["-c", 'sh "$1" "$2" & wait', "test", script, deadlineReady],
      1500,
      true,
    );
    const tick = Symbol("tick");
    while (!existsSync(deadlineReady)) {
      const step = await Promise.race([delay(10, tick), pending]);
      if (step !== tick) break;
    }
    if (!existsSync(deadlineReady))
      throw new Error("Native deadline fixture did not publish grandchild PID.");
    const leaf = Number(readFileSync(deadlineReady, "utf8").trim());
    if (Number.isInteger(leaf) && leaf > 1) trackedPids.add(leaf);
    // Guard against reparenting to a user subreaper (e.g. systemd --user):
    // only track and signal leader when it is a direct child of this process.
    const leafStat = procStat(leaf);
    const leader =
      leafStat !== undefined &&
      leafStat.parent > 1 &&
      procStat(leafStat.parent)?.parent === process.pid
        ? leafStat.parent
        : undefined;
    if (leader !== undefined) trackedPids.add(leader);
    if (!Number.isInteger(leaf) || leaf <= 1 || leader === undefined)
      throw new Error("Native deadline fixture recorded invalid PIDs.");
    if ((await pending) !== undefined) throw new Error("Native deadline must return undefined.");
    await waitGone([leaf, leader], "Native deadline left process group member alive");

    const exitReady = join(work, "exit-ready");
    const exitResult = await superviseProcess(
      shellProgram(),
      [
        "-c",
        'sh "$1" "$2" & while [ ! -f "$2" ]; do sleep 0.01; done; exit 1',
        "test",
        script,
        exitReady,
      ],
      5000,
      true,
    );
    const exitLeaf = existsSync(exitReady)
      ? Number(readFileSync(exitReady, "utf8").trim())
      : undefined;
    if (exitLeaf !== undefined && Number.isInteger(exitLeaf) && exitLeaf > 1)
      trackedPids.add(exitLeaf);
    if (exitResult !== undefined) throw new Error("Native nonzero exit must return undefined.");
    if (exitLeaf === undefined)
      throw new Error("Native nonzero exit fixture did not publish grandchild PID.");
    if (!Number.isInteger(exitLeaf) || exitLeaf <= 1)
      throw new Error("Native nonzero exit fixture recorded invalid PID.");
    await waitGone([exitLeaf], "Native nonzero leader exit left grandchild alive");
  } finally {
    for (const pid of trackedPids) if (procStat(pid) !== undefined) killTracked(pid);
    rmSync(work, { recursive: true, force: true });
  }
} else if (mode === "check-fds") {
  const inherited = "/proc/self/fd/3";
  if (!existsSync(inherited)) throw new Error("Pass a pipe on fd 3.");
  // The runtime may reuse the closed descriptor for a socket.
  const pipe = readlinkSync(inherited);
  await writeProcessScan(process.argv.slice(3));
  if (existsSync(inherited) && readlinkSync(inherited) === pipe)
    throw new Error("Close inherited fd 3 before scanning.");
} else if (mode === "scan") {
  const view = await processObservation()([{ target: lock }]);
  console.log(view.failure ?? JSON.stringify(view.match?.(lock)));
} else if (mode === "contend") {
  try {
    await withMaintenanceLock(lock, () => undefined, { waitMs: 0 });
    throw new Error("Acquired " + lock + "; start a holder first.");
  } catch (error) {
    if (!(error instanceof ToolError) || error.code !== "LOCK_BUSY") throw error;
    console.log(error.message);
  }
} else if (mode === "hold") {
  await withMaintenanceLock(lock, async () => {
    writeFileSync(ready, String(process.pid));
    for (let waited = 0; !existsSync(release); waited += 10) {
      if (waited > 30000) throw new Error("Create " + release + " to release the lock.");
      await delay(10);
    }
  });
} else {
  const entry = pruneEntry();
  if (entry.length !== 1 || entry[0] !== process.execPath)
    throw new Error("Resolve background prune through the running native executable.");
  const root = mode;
  if (root === "") throw new Error("Pass an empty temporary directory.");
  const id = hostId(root);
  atomicWrite(root + "/status.json", "{}");
  if (
    id !== hostId(root) ||
    runId(id).length !== 62 ||
    gitContext(".").head.length === 0 ||
    !ownerAlive(currentOwner()) ||
    sweepTemporaries(root) !== 0
  )
    throw new Error("Check native host identity, process tokens and Git metadata.");
  const dir = root + "/receipts";
  const request = { command: "put", fingerprint: fingerprint("request") };
  const options = {
    lock: <T>(work: () => T) => withMaintenanceLock(root + "/lock.sqlite", work),
  };
  const first = await reserveReceipt(dir, "key", request, options);
  if (first.replay) throw new Error("Check native receipt reservation.");
  first.plan({ runId: "run" });
  first.complete("ok");
  const second = await reserveReceipt(dir, "key", request, options);
  const swept = sweepReceipts(dir);
  if (!second.replay || second.data !== "ok" || swept.removed !== 0 || swept.unreadable.length > 0)
    throw new Error("Check native receipt persistence.");
  probeGuard();
}
