import { lstatSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  fingerprint,
  isTimestamp,
  ownerAlive,
  parseOwner,
  parseReceipt,
  readRecord,
  reserveReceipt,
  ToolError,
  writeRecord,
} from "../shared/index.ts";
import { addUsage, fold, journaled, PRODUCER, save, snapshot, threshold } from "./accounting.ts";
import { collector, protections, shard } from "./gc.ts";
import { markPruned, readImport } from "./import-index.ts";
import type { Hooks } from "./ingest.ts";
import { checkDir, discard, flush, present, refuse, repoDir, subdir, validKey } from "./layout.ts";
import { day } from "./links.ts";
import { index, needsIndex, recover } from "./publication.ts";
import { invalidRecord, manifestFor, record } from "./records.ts";
import { locked, RUN_ID, STAGE, type Effects } from "./reservation.ts";
import {
  DAY,
  entries,
  list,
  pins,
  policy,
  preserved,
  resolverSettings,
  resolveStates,
  type Cache,
  retention,
  stamp,
} from "./retention.ts";
import { settings as effective } from "./settings.ts";
import type {
  EvidenceManifestV2,
  PinRecord,
  PruneOptions,
  PruneReport,
  ReconcileReport,
  StoreConfig,
} from "./types.ts";

export function repositories(root: string): string[] {
  const keys: string[] = [];
  function visit(path: string, key: string) {
    if (present(join(path, ".repo.json"))) {
      keys.push(key);
      return;
    }
    for (const name of list(path)) {
      const child = join(path, name);
      if (lstatSync(child).isDirectory()) visit(child, key ? key + "/" + name : name);
    }
  }
  visit(join(root, "v2"), "");
  return keys.sort();
}

function emptyReport(repo: string, applied: boolean): PruneReport & ReconcileReport {
  return {
    repo,
    applied,
    removedRuns: 0,
    removedBlobs: 0,
    removedStages: 0,
    removedQuarantineEntries: 0,
    removedPins: 0,
    removedReceipts: 0,
    reclaimedLogicalBytes: 0,
    reclaimedPhysicalBytes: 0,
    hasMore: false,
    issues: [],
    repairedPointers: 0,
    removedPointers: 0,
    repairedReceipts: 0,
    recoveredJournalEntries: 0,
    refreshedStatus: false,
  };
}

function issueFor(path: string, error: unknown): import("./types.ts").MaintenanceIssue {
  return {
    path,
    code:
      error instanceof ToolError && error.code.startsWith("EVIDENCE_") ? error.code : "EVIDENCE_IO",
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof ToolError ? { nextAction: error.nextAction } : {}),
  };
}

export async function maintainAll(
  root: string,
  config: StoreConfig,
  hooks: Hooks,
  options: PruneOptions,
  prune: boolean,
): Promise<(PruneReport & ReconcileReport)[]> {
  const reports = [];
  for (const key of repositories(root)) {
    try {
      reports.push(await maintain(root, key, effective(config, key), hooks, options, prune));
    } catch (error) {
      const r = emptyReport(key, options.apply ?? false);
      r.issues.push(issueFor(join(root, "v2", key), error));
      r.hasMore = true;
      reports.push(r);
    }
  }
  return reports;
}

export interface Eviction {
  reason: "repo_high" | "host_high" | "disk_headroom";
  buckets: Map<number, string[]>;
}

export async function maintain(
  root: string,
  repo: string,
  config: StoreConfig,
  hooks: Hooks,
  options: PruneOptions,
  prune: boolean,
  eviction?: Eviction,
): Promise<PruneReport & ReconcileReport> {
  const applied = options.apply ?? false;
  const now = options.now?.getTime() ?? Date.now();
  const budget = options.maxWorkMs ?? 10000;
  if (!Number.isSafeInteger(budget) || budget < 0 || !Number.isFinite(now))
    refuse(
      "EVIDENCE_USAGE",
      "Invalid maintenance options.",
      "Pass a valid date and nonnegative integer maxWorkMs.",
    );
  const end = Date.now() + budget;
  const rules = policy(config);
  const r = emptyReport(repo, applied);
  const base = join(root, "v2", repo);
  if (!present(base)) return r;
  if (!validKey(repo) || record(join(base, ".repo.json"))?.repo !== repo) invalidRecord(base);
  repoDir(root, repo);
  const { idempotencyKey: key } = options;
  const reservation =
    !applied || key === undefined
      ? undefined
      : await reserveReceipt(
          subdir(base, "idempotency"),
          key,
          {
            command: "prune",
            fingerprint: fingerprint(
              JSON.stringify({
                apply: applied,
                now: options.now,
                maxWorkMs: budget,
                resolver: typeof options.resolver === "function" ? "callback" : options.resolver,
              }),
            ),
          },
          {
            lock: (work) => locked(base, work),
            recover(effects) {
              if (effects === undefined) return;
              const data = effects as typeof r;
              if (data.repo !== repo) invalidRecord(base);
              return { data };
            },
          },
        );
  if (reservation?.replay === true) return reservation.data as typeof r;
  const active = reservation;
  const resolver = resolverSettings(
    config.changeRequestResolver,
    options.resolver,
    config.repos?.[repo]?.changeRequestResolver,
  );
  let resolution: import("./retention.ts").Resolution = { updates: new Map(), deferred: new Set() };
  const states = new Map<string, Cache>();
  const gc = collector(base, r, hooks.checkpoint, now);
  function issue(path: string, error: unknown) {
    r.issues.push(issueFor(path, error));
  }
  async function work() {
    const cursor = join(base, "prune-cursor.json");
    const progress = record(cursor) ?? { version: 1 };
    const initial = JSON.stringify(progress);
    if (
      eviction &&
      eviction.reason !== "disk_headroom" &&
      typeof progress.noCandidatesAt === "number" &&
      now >= progress.noCandidatesAt &&
      now - progress.noCandidatesAt < 300000 &&
      !present(join(base, "gc.pending.json"))
    )
      return;
    for (const name of [
      "incoming",
      "runs",
      "pins",
      "trash",
      "links",
      "quarantine",
      "blobs",
      "blobs/sha256",
      "idempotency",
      "import",
      "links/change-request",
      "status-deltas",
      "diagnostics",
    ]) {
      const path = join(base, name);
      if (present(path)) checkDir(path);
    }
    // Snapshot repair reports its own new backup later in this pass.
    for (const name of list(base))
      if (name.endsWith(".invalid")) preserved(join(base, name), r.issues);
    if (applied) {
      subdir(base, "trash");
      r.recoveredJournalEntries = gc.recover();
    }
    for (const [id, update] of Array.from(resolution.updates)) {
      const { path, before, value } = update;
      if ((present(path) ? JSON.stringify(stamp(path)) : "") !== before) continue;
      if (applied)
        writeRecord(
          path,
          JSON.stringify({
            ...record(path),
            version: 1,
            updatedAt: undefined,
            closedAt: undefined,
            mergedAt: undefined,
            ...value,
          }),
        );
      states.set(id, value);
    }
    if (prune && !eviction && resolver.enabled) progress.resolver = resolution.last;
    function exhausted() {
      if (Date.now() < end) return false;
      r.hasMore = true;
      if (applied && !eviction && initial !== JSON.stringify(progress))
        writeRecord(cursor, JSON.stringify(progress));
      return true;
    }
    if (exhausted()) return;
    if (applied) {
      if (!prune) {
        try {
          snapshot(base, repo);
        } catch (error) {
          if (!(error instanceof ToolError) || error.code !== "EVIDENCE_IO") throw error;
          const path = join(base, "status.json");
          let backup = path + ".invalid";
          for (let n = 1; present(backup); n++) backup = path + "." + n + ".invalid";
          renameSync(path, backup);
          flush(base);
          r.issues.push({
            path: backup,
            code: error.code,
            message: "Preserved invalid snapshot. " + error.message,
            nextAction:
              "Inspect the saved snapshot for historical counters that cannot be rebuilt from runs.",
          });
        }
      }
      const batch = threshold(config);
      for (;;) {
        try {
          fold(base, repo, batch);
        } catch (error) {
          issue(base, error);
          break;
        }
        const s = snapshot(base, repo);
        if (
          s.folded.length < batch &&
          s.foldedEvents.length < batch &&
          s.deltaOffset === undefined &&
          s.eventOffset === undefined
        )
          break;
        if (exhausted()) return;
      }
    }
    // Capture membership after folding. Later publications retain their deltas.
    const runs = entries(join(base, "runs"), RUN_ID, r.issues);
    const blocked = new Set<string>();
    const stages = new Set<string>();
    const incoming = join(base, "incoming");
    let unsafe = false;
    const incomingStages = entries(incoming, STAGE, r.issues);
    await hooks.checkpoint?.("stages-listed");
    for (const name of incomingStages) {
      const dir = join(incoming, name);
      let id: unknown;
      try {
        checkDir(dir);
        let owner: ReturnType<typeof parseOwner>;
        const ownerPath = join(dir, ".owner.json");
        let protectedOwner = false;
        try {
          owner = parseOwner(readRecord(ownerPath));
        } catch (error) {
          // Writers publish atomically. Only malformed content can stand in for a missing owner.
          if (!(
            error instanceof ToolError &&
            error.code === "UNREADABLE_RECORD" &&
            error.cause === undefined
          )) {
            if (!present(dir)) continue;
            protectedOwner = true;
            issue(
              ownerPath,
              error instanceof ToolError && error.code === "UNSUPPORTED_RECORD"
                ? error
                : new ToolError(
                    "EVIDENCE_IO",
                    String(error),
                    "Restore read access to " + ownerPath + " and retry maintenance.",
                  ),
            );
          }
        }
        const clock = owner ? now : Math.min(now, Date.now());
        const since = owner ? Date.parse(owner.startedAt) : lstatSync(dir).mtimeMs;
        const stale = clock - since >= rules.incomingStaleMinutes * 60000;
        const intentPath = join(dir, ".intent.json");
        let intent;
        try {
          intent = record(intentPath);
          id = intent?.runId;
          if (intent && (typeof id !== "string" || !RUN_ID.test(id))) invalidRecord(intentPath);
        } catch (error) {
          if (!present(dir)) continue;
          unsafe = true;
          issue(intentPath, error);
          continue;
        }
        if (protectedOwner || (owner ? ownerAlive(owner) : !stale)) {
          stages.add(name);
          if (typeof id === "string") blocked.add(id);
          continue;
        }
        if (typeof id === "string") {
          const m = manifestFor(base, id);
          if (m && applied) index(base, m, intent?.pin as PinRecord | null, true);
          if (!m && applied) {
            const path = join(base, "links/by-day", day(id), id + ".json");
            if (record(path)?.stage === name) {
              rmSync(path);
              r.removedPointers++;
            }
          }
        }
        if (stale) {
          if (applied) discard(dir);
          r.removedStages++;
        } else if (typeof id === "string") blocked.add(id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !present(dir)) continue;
        stages.add(name);
        if (typeof id === "string") blocked.add(id);
        issue(dir, error);
      }
    }
    for (const file of entries(join(base, "idempotency"), /^[a-f0-9]{64}\.json$/u, r.issues)) {
      const path = join(base, "idempotency", file);
      try {
        const receipt = parseReceipt(path);
        if (
          receipt?.state === "completed" &&
          prune &&
          now - Date.parse(receipt.completedAt) >= rules.receiptDays * DAY
        ) {
          if (applied) rmSync(path);
          r.removedReceipts++;
        } else if (
          receipt?.state === "pending" &&
          !ownerAlive(receipt.owner) &&
          ["put", "withDurableRun", "import"].includes(receipt.command) &&
          applied &&
          !unsafe
        ) {
          const effects = (receipt.effects ?? {}) as Effects;
          if (effects.stage !== undefined && stages.has(effects.stage)) continue;
          const data = recover(base, effects);
          if (data)
            writeRecord(
              path,
              JSON.stringify({
                ...receipt.record,
                effects: undefined,
                state: "completed",
                completedAt: new Date().toISOString(),
                data,
              }),
            );
          else rmSync(path);
          r.repairedReceipts++;
        }
      } catch (error) {
        issue(path, error);
        unsafe = true;
      }
    }
    if (prune)
      for (const name of list(join(base, "quarantine"))) {
        const path = join(base, "quarantine", name);
        try {
          checkDir(path);
          const t = record(join(path, ".refused.json"))?.createdAt;
          if (!name.startsWith("refused-") || !isTimestamp(t)) invalidRecord(path);
          if (now - Date.parse(t) >= rules.quarantineHours * 3600000) {
            if (applied) discard(path);
            r.removedQuarantineEntries++;
          }
        } catch (error) {
          issue(path, error);
        }
      }
    const protectedIds = new Set<string>();
    try {
      for (const { pin, path } of pins(base, r.issues)) {
        if (prune && pin.expiresAt !== null && Date.parse(pin.expiresAt) <= now) {
          if (applied) rmSync(path);
          r.removedPins++;
        } else for (const id of pin.runIds) protectedIds.add(id);
      }
    } catch (error) {
      issue(join(base, "pins"), error);
      unsafe = true;
    }
    const s = snapshot(base, repo);
    const rebuilt: import("./accounting.ts").Snapshot = {
      ...s,
      byProducer: {},
      runs: 0,
      logicalBytes: 0,
      asOf: null as string | null,
      pinnedBytes: 0,
      invalid: 0,
    };
    const candidates: EvidenceManifestV2[] = [];
    const inodes = new Set<string>();
    let physical = 0;
    function count(path: string) {
      const info = lstatSync(path, { bigint: true });
      if (!info.isFile()) invalidRecord(path);
      const key = String(info.ino);
      if (!inodes.has(key)) {
        physical += Number(info.blocks) * 512;
        inodes.add(key);
      }
      return Number(info.size);
    }
    for (const id of runs) {
      if (eviction && exhausted()) return;
      const path = join(base, "runs", id);
      try {
        checkDir(path);
        const m = manifestFor(base, id);
        if (
          !m ||
          m.repo !== repo ||
          !PRODUCER.test(m.producer) ||
          !isTimestamp(m.createdAt) ||
          !Number.isSafeInteger(m.summary.logicalBytes) ||
          m.summary.logicalBytes < 0
        )
          invalidRecord(path);
        if (s.folded.includes(id) || !present(join(base, "status-deltas", id + ".json")))
          addUsage(rebuilt, id, { producer: m.producer, logicalBytes: m.summary.logicalBytes });
        if (protectedIds.has(id))
          rebuilt.pinnedBytes = (rebuilt.pinnedBytes ?? 0) + m.summary.logicalBytes;
        if (blocked.has(id)) continue;
        for (const f of m.files) {
          if (
            f.path.split("/").some((x) => !x || x === "." || x === "..") ||
            count(join(path, "files", f.path)) !== f.bytes
          )
            invalidRecord(path);
          if (f.bytes && m.dedupMode === "hardlink") {
            const blob = shard(base, f.sha256);
            if (!present(blob))
              issue(
                blob,
                new ToolError(
                  "EVIDENCE_INVALID_RUN",
                  "Missing blob for run " + id + ".",
                  "Restore the blob from a verified copy of the run payload or rerun the producer.",
                ),
              );
            else if (count(blob) !== f.bytes) invalidRecord(blob);
          }
        }
        if (needsIndex(base, m)) {
          if (applied) index(base, m, null, true);
          r.repairedPointers++;
        }
        if (prune && !protectedIds.has(id) && !unsafe) candidates.push(m);
      } catch (error) {
        issue(path, error);
        rebuilt.invalid = (rebuilt.invalid ?? 0) + 1;
      }
    }
    // Reconcile marks an import whose run left the store outside a finished prune.
    if (!prune && !eviction) {
      const gone = journaled(base);
      for (const file of entries(join(base, "import"), /^[a-f0-9]{64}\.json$/u, r.issues)) {
        if (Date.now() >= end) {
          r.hasMore = true;
          break;
        }
        const digest = file.slice(0, -".json".length);
        try {
          const found = readImport(base, digest);
          if (!found || found.prunedAt !== undefined || gone(found.runId)) continue;
          // A damaged run still holds its directory; only a missing one was removed.
          if (present(join(base, "runs", found.runId))) continue;
          if (applied) markPruned(base, digest, found.runId, new Date(now).toISOString());
          r.repairedPointers++;
        } catch (error) {
          issue(join(base, "import", file), error);
        }
      }
    }
    if (applied && rebuilt.invalid !== 0) save(base, { ...s, invalid: rebuilt.invalid ?? 0 });
    if (applied && rebuilt.invalid === 0) {
      // A stage can disappear during enumeration. Count only observed files
      // and never follow a producer symlink into another directory.
      function incomingSize(dir: string): number {
        const info = lstatSync(dir, { throwIfNoEntry: false });
        if (info?.isFile() === true) return info.blocks * 512;
        if (info?.isDirectory() !== true) return 0;
        return list(dir).reduce((n, name) => n + incomingSize(join(dir, name)), 0);
      }
      try {
        rebuilt.incomingBytes = incomingSize(incoming);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") issue(incoming, error);
      }

      rebuilt.physicalBytes = physical;
      if (JSON.stringify(s) !== JSON.stringify(rebuilt)) save(base, rebuilt);
      r.refreshedStatus = true;
    }
    if (rebuilt.invalid !== 0) candidates.length = 0;
    for (const m of candidates) {
      if (!eviction && typeof progress.last === "string" && m.runId <= progress.last) continue;
      if (Date.now() >= end) {
        r.hasMore = true;
        break;
      }
      const id = m.runId;
      try {
        if (eviction) {
          const { priority } = retention(base, m, config, now, states, applied);
          if (priority <= (eviction.reason === "disk_headroom" ? 3 : 2)) {
            const ids = eviction.buckets.get(priority) ?? [];
            ids.push(id);
            eviction.buckets.set(priority, ids);
          }
          continue;
        }
        const observed = protections(base, id);
        const activePins = pins(base)
          .filter(({ pin }) => pin.runIds.includes(id))
          .map(({ pin: { pinId, expiresAt } }) => ({ pinId, expiresAt }));
        const { expiry } = retention(
          base,
          m,
          config,
          now,
          states,
          applied,
          resolution.deferred,
          activePins,
        );
        if (expiry <= now) {
          active?.plan({ ...r, hasMore: true });
          await gc.remove(m, observed, "ttl");
        }
      } catch (error) {
        issue(id, error);
        if (present(join(base, "gc.pending.json"))) {
          r.hasMore = true;
          break;
        }
      }
      progress.last = id;
    }
    const requests = join(base, "prune-requests");
    const names = entries(requests, /^\d{12}\.json$/u, r.issues);
    let retained = false;
    for (const name of names.reverse()) {
      const path = join(requests, name);
      try {
        const marker = record(path);
        if (!marker) continue;
        if (!isTimestamp(marker.createdAt) || marker.sequence !== Number(name.slice(0, 12)))
          invalidRecord(path);
        if (applied && retained) rmSync(path, { force: true });
        retained = true;
      } catch (error) {
        issue(path, error);
        if (applied && present(path)) {
          let backup = path + ".invalid";
          for (let n = 1; present(backup); n++) backup = path + "." + n + ".invalid";
          renameSync(path, backup);
          flush(requests);
        }
      }
    }
    if (
      eviction &&
      eviction.reason !== "disk_headroom" &&
      !eviction.buckets.size &&
      !r.hasMore &&
      !unsafe &&
      rebuilt.invalid === 0
    )
      writeRecord(cursor, JSON.stringify({ ...progress, noCandidatesAt: now }));
    if (!eviction && !r.hasMore) {
      delete progress.last;
      if (
        !unsafe &&
        rebuilt.invalid === 0 &&
        (!prune || now - Number(progress.sweep ?? 0) >= DAY)
      ) {
        const dir = join(base, "blobs/sha256");
        outer: for (const prefix of list(dir))
          for (const digest of list(join(dir, prefix))) {
            if (typeof progress.digest === "string" && digest <= progress.digest) continue;
            if (Date.now() >= end) {
              r.hasMore = true;
              break outer;
            }
            if (digest.slice(0, 2) !== prefix) invalidRecord(dir);
            gc.blob(digest);
            progress.digest = digest;
          }
        if (!r.hasMore) {
          delete progress.digest;
          progress.sweep = now;
        }
      }
    }
    if (resolution.deferred.size) r.hasMore = true;
    if (applied && !eviction) {
      if (initial !== JSON.stringify(progress)) writeRecord(cursor, JSON.stringify(progress));
      if (prune && !r.hasMore && !r.issues.length) {
        const current = snapshot(base, repo);
        const lastSuccess = Math.floor(now / 1000);
        if (current.lastSuccess !== lastSuccess) save(base, { ...current, lastSuccess });
      }
    }
  }
  try {
    if (prune && !eviction)
      resolution = await resolveStates(
        base,
        repo,
        resolver,
        now,
        end - Math.ceil((budget * 2) / 3),
        r.issues,
      );
    if (applied) {
      const wait =
        eviction && eviction.reason !== "disk_headroom" ? 0 : Math.max(0, end - Date.now());
      await locked(base, work, wait);
    } else await work();
    if (active !== undefined) active.complete(r);
    return r;
  } catch (error) {
    if (active !== undefined) active.abandon();
    throw error;
  }
}

// The host visits one priority across all repos before advancing. Keep only
// IDs across lock boundaries and repeat the deletion decision under the lock.
export async function evictBatch(
  base: string,
  repo: string,
  config: StoreConfig,
  hooks: Hooks,
  ids: string[],
  priority: number,
  reason: Eviction["reason"],
  done: () => boolean,
  waitMs: number,
): Promise<void> {
  await locked(
    base,
    async () => {
      const gc = collector(base, emptyReport(repo, true), hooks.checkpoint);
      gc.recover();
      for (const id of ids) {
        if (done()) return;
        const m = manifestFor(base, id);
        if (!m || m.repo !== repo) continue;
        const observed = protections(base, id);
        if (pins(base).some(({ pin }) => pin.runIds.includes(id))) continue;
        if (retention(base, m, config, Date.now(), new Map(), false).priority === priority)
          await gc.remove(m, observed, reason);
      }
    },
    waitMs,
  );
}
