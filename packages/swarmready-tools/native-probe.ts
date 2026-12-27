import { Buffer } from "node:buffer";
import { existsSync, readlinkSync, writeFileSync } from "node:fs";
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
} else if (mode === "observer") {
  const output = await superviseProcess(shellProgram(), ["-c", "exec /bin/cat"], 2000, undefined, {
    input: Buffer.from([0, 255]),
    rejectStderr: true,
  });
  if (output?.toString("hex") !== "00ff") throw new Error("Round-trip binary observer input.");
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
