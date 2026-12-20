import { rmSync } from "node:fs";
import { join } from "node:path";

import { fingerprint, writeRecord, ToolError } from "../shared/index.ts";
import { removeDelta, journaled } from "./accounting.ts";
import { needsImport, recordImport } from "./import-index.ts";
import { discard, present, subdir } from "./layout.ts";
import { day, summary, pointer, validPin } from "./links.ts";
import { installLink } from "./protection.ts";
import { manifestFor } from "./records.ts";
import { RUN_ID, STAGE, type Effects, type Outcome } from "./reservation.ts";
import type { PinRecord, EvidenceManifestV2, EvidenceWarning } from "./types.ts";
// A receipt can only restore the initial pin for this one run. Check its
// identity before creating any paths or pointers during recovery.
function validatePin(value: unknown, id: string): void {
  if (value === null) return;
  const pin = value as Partial<PinRecord> | undefined;
  if (!validPin(pin) || pin.runIds.length !== 1 || pin.runIds[0] !== id)
    throw new ToolError(
      "EVIDENCE_RECOVERY_REQUIRED",
      "Invalid planned pin for " + id + ".",
      "swarmready evidence reconcile --apply",
    );
}

export function indexes(m: EvidenceManifestV2, recovering: boolean): [string, string][] {
  const { runId: id, producer, source } = m;
  const keys: [string, string][] = [];
  if (recovering) keys.push(["by-day", day(id)]);
  keys.push(["producer", producer]);
  if (m.actor.agentRunId !== undefined) keys.push(["agent", fingerprint(m.actor.agentRunId)]);
  if (source.branch !== null) keys.push(["branch", fingerprint(source.branch)]);
  if (source.worktree !== null) keys.push(["worktree", fingerprint(source.worktree)]);
  if (source.headSha !== null) keys.push(["commit", source.headSha]);
  return keys;
}

export function needsIndex(base: string, m: EvidenceManifestV2): boolean {
  const cr = m.source.initialChangeRequest;
  const file = m.runId + ".json";
  if (cr !== null && !present(join(base, "links/change-request", cr, file))) return true;
  if (needsImport(base, m)) return true;
  return indexes(m, true).some(([kind, key]) => {
    const dir = join(base, "links", kind, key);
    return (
      !present(join(dir, file)) || (kind === "worktree" && !present(join(dir, ".worktree.json")))
    );
  });
}

// Publish the remaining immutable pointers and the planned pin. Every write is
// no-clobber, so a retry that completes a crashed attempt repeats it safely.
export function index(
  base: string,
  m: EvidenceManifestV2,
  pin: PinRecord | null,
  recovering: boolean,
  underLock = true,
  warnings?: EvidenceWarning[],
  onClaim?: () => void,
): void {
  validatePin(pin, m.runId);
  const record = summary(m);
  const { runId: id, source } = m;
  for (const [kind, key] of indexes(m, recovering))
    if (!recovering || !present(join(base, "links", kind, key, id + ".json")))
      pointer(base, kind, key, id, record);
  // Durable: it outlives the run, so a pruned import is never repeated.
  recordImport(base, m);
  if (source.worktree !== null) {
    const hash = fingerprint(source.worktree);
    const meta = join(base, "links/worktree", hash, ".worktree.json");
    if (!present(meta))
      writeRecord(
        meta,
        JSON.stringify({ version: 1, path: source.worktree, goneObservedAt: null }),
        "create",
      );
  }

  // Install protection first, then recheck the run, so a concurrent prune
  // either sees the protection after its move or this attempt withdraws it.
  const created: string[] = [];
  const cr = source.initialChangeRequest;
  const intents: string[] = [];
  try {
    if (pin) {
      const path = join(subdir(base, "pins"), pin.pinId + ".json");
      if (writeRecord(path, JSON.stringify(pin), "create")) created.push(path);
    }
    if (cr !== null) {
      try {
        installLink(base, cr, m, m.createdAt, intents, created, underLock, onClaim);
      } catch (e) {
        if (!warnings || !(e instanceof ToolError) || e.code !== "EVIDENCE_IN_PROGRESS") throw e;
        warnings.push({
          code: e.code,
          message:
            e.message +
            " Check the " +
            cr +
            " link after the writer finishes and retry linkChangeRequest if missing.",
        });
      }
    }
    if ((cr !== null || pin) && !present(join(base, "runs", id, "manifest.json"))) {
      for (const path of created) rmSync(path, { force: true });
      throw new ToolError(
        "EVIDENCE_RUN_NOT_FOUND",
        "Run " + id + " was removed while its pin or change-request link was written.",
        "Rerun the producer with a new idempotency key.",
      );
    }
  } finally {
    for (const path of intents) rmSync(path, { force: true });
  }
}

export function stagePath(base: string, name: unknown): string | undefined {
  return typeof name === "string" && STAGE.test(name) ? join(base, "incoming", name) : undefined;
}

/** Complete a dead keyed attempt that published, or roll back one that did not. */
export function recover(base: string, effects: Effects): Outcome | undefined {
  const stage = stagePath(base, effects.stage);
  const id = typeof effects.runId === "string" && RUN_ID.test(effects.runId) ? effects.runId : "";
  const manifest = id !== "" ? manifestFor(base, id) : undefined;
  if (manifest !== undefined) {
    index(base, manifest, effects.pin ?? null, true);
    if (stage !== undefined) discard(stage);
    return {
      runId: id,
      resultJson: effects.resultJson,
      result: effects.result,
      ...(effects.failure === undefined ? {} : { failure: effects.failure }),
    };
  }
  // Prune may have moved the run to trash and can still restore it. Keep the
  // receipt pending until the journal resolves the run's fate.
  if (id !== "" && journaled(base)(id))
    throw new ToolError(
      "EVIDENCE_RECOVERY_REQUIRED",
      "Run " + id + " is in the deletion journal, so its fate is unresolved.",
      "Run swarmready evidence reconcile --apply, then retry the same command.",
    );
  if (id !== "") {
    rmSync(join(base, "links", "by-day", day(id), id + ".json"), { force: true });
    removeDelta(base, id);
  }
  if (stage !== undefined) discard(stage);
  return undefined;
}
