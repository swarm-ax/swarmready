import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  recordBytes,
  writeRecord,
  fingerprint,
  currentOwner,
  hostId,
  requirePlatform,
  runId,
  ToolError,
} from "../shared/index.ts";
import { removeDelta, PRODUCER, recordCounters, settle, threshold } from "./accounting.ts";
import { admit, burst, metrics } from "./capacity.ts";
import { importEntries, type ImportSpec } from "./import.ts";
import {
  checkChain,
  importFiles,
  ingest,
  inputStat,
  realBase,
  type Dir,
  type Hooks,
} from "./ingest.ts";
import {
  bindRepo,
  cancelled,
  checkDir,
  describe,
  discard,
  flush,
  present,
  refuse,
  repoDir,
  storeRoot,
  subdir,
  type Binding,
} from "./layout.ts";
import { usage, day, summary, pointer, changeRequestId, plan } from "./links.ts";
import { maintain, maintainAll } from "./maintenance.ts";
import { retryAbandoned } from "./protection.ts";
import { index, stagePath, recover } from "./publication.ts";
import { reader, boundary, findRefs } from "./read.ts";
import { MAX_MANIFEST_BYTES } from "./records.ts";
import { locked, reserve, type Outcome } from "./reservation.ts";
import { policy } from "./retention.ts";
import { settings as effective } from "./settings.ts";
import { hostSize } from "./size.ts";
import type {
  CommittedRun,
  EvidenceManifestV2,
  EvidenceStore,
  EvidenceWarning,
  PinRecord,
  Producer,
  PutOptions,
  RepoEvidenceStore,
  StoreConfig,
} from "./types.ts";

function quietly(work: () => void) {
  try {
    work();
  } catch {
    // The primary error wins. Reconcile reaps a dead stage or pending receipt.
  }
}

function validate(state: State, options: PutOptions, paths: string[] | undefined) {
  const { config, binding, root } = state;
  const { producer, pin: input, approvalReason } = options;
  const pin =
    input === undefined
      ? undefined
      : {
          ref: input.ref,
          reason: input.reason,
          days: input.days === undefined ? (config.retention?.defaultPinDays ?? 180) : input.days,
        };
  const changeRequest = changeRequestId({ ...options });
  const metadata = describe(options, binding, config, root, changeRequest);
  // Measure escaped UTF-8 together. Reserve space for the generated IDs,
  // timestamps, field names and receipt reference in the publication intent.
  const fields = JSON.stringify([
    binding.repo,
    producer,
    changeRequest,
    metadata.actor,
    pin,
    approvalReason,
  ]);
  if (Buffer.byteLength(fields) > recordBytes - 4096)
    refuse(
      "EVIDENCE_INVALID_INPUT",
      "Evidence metadata exceeds the small record limit.",
      "Shorten the pin, actor and approval fields or store large text in evidence files.",
    );

  if (
    options.extensions !== undefined &&
    Buffer.byteLength(JSON.stringify(options.extensions)) > MAX_MANIFEST_BYTES
  )
    refuse(
      "EVIDENCE_INVALID_INPUT",
      "Extension metadata exceeds the manifest limit.",
      "Store large extension data in evidence files.",
    );
  if (!PRODUCER.test(producer) || producer.length > 255)
    usage(
      "Invalid producer " + JSON.stringify(producer) + ".",
      "Use a lowercase kebab-case producer.",
    );
  if (
    pin &&
    (!pin.ref.trim() ||
      !pin.reason.trim() ||
      (pin.days != null &&
        (!Number.isSafeInteger(pin.days) || pin.days <= 0 || pin.days > 2000000)))
  )
    usage("Invalid pin.", "Supply ref, reason, and whole days from 1 to 2000000, or null.");
  const ceiling = config.quotas?.maxRunCeilingBytes ?? 1073741824;
  const limit = options.maxBytes ?? config.quotas?.maxRunBytes ?? 134217728;
  if (
    !Number.isSafeInteger(limit) ||
    !Number.isSafeInteger(ceiling) ||
    limit < 0 ||
    limit > ceiling
  )
    usage(
      "Invalid run limit.",
      "Set --max-bytes (API: maxBytes) to nonnegative integer bytes within the ceiling.",
    );
  if (paths?.length === 0) usage("No input files.", "Supply at least one regular file.");
  return { limit, changeRequest, metadata, producer, pin, approvalReason };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonical(record[key])]),
  );
}

// Never hand a caller-owned object to the receipt serializer. A getter or a
// custom toJSON could otherwise return a different value on each plan.
function snapshotResult(value: unknown): { json: string; copy: unknown } {
  try {
    const json = JSON.stringify(value);
    const copy: unknown = JSON.parse(json);
    if (isDeepStrictEqual(copy, value)) return { json, copy };
  } catch {
    // Unserializable and lossy values both fail before publication.
  }
  refuse(
    "EVIDENCE_INVALID_INPUT",
    "Keyed results reject null-prototype objects, -0, Date and lossy toJSON methods or getters.",
    "Return data that round-trips through JSON unchanged, or omit idempotencyKey.",
  );
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  let prefix = message.slice(0, 1000);
  while (Buffer.byteLength(JSON.stringify(prefix)) > 1536)
    prefix = prefix.slice(0, Math.floor(prefix.length * 0.9));
  return prefix === message ? message : prefix + "…";
}

/** The failure a keyed commitOnError attempt recorded, replayed on retry. */
function producerFailed(runId: string, failure: { message: string }) {
  return Object.assign(
    new ToolError(
      "EVIDENCE_PRODUCER_FAILED",
      "Producer failed: " + failure.message,
      "Fix the producer and rerun with a new idempotency key; run " +
        runId +
        " holds its diagnostics.",
    ),
    { runId },
  );
}

function named(base: string, path: string | undefined) {
  return inputStat(resolve(base, path ?? ""))?.isFile() === true;
}

function identity(path: string): Dir {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory())
    refuse(
      "EVIDENCE_INVALID_INPUT",
      "Staged path " + path + " is not a directory.",
      "Leave the producer directory in place.",
    );
  return { path, dev: info.dev, ino: info.ino };
}

interface State {
  root: string;
  config: StoreConfig;
  defaults: StoreConfig;
  hooks: Hooks;
  binding: Binding;
}

export function openRepoReadOnly(
  config: StoreConfig,
  selector: string,
  rootFromConfig = false,
): Pick<RepoEvidenceStore, "repo" | "findRefs" | "verifyRef" | "verifyRun"> {
  requirePlatform();
  if ((config as Partial<StoreConfig> | undefined)?.policy == null)
    refuse(
      "EVIDENCE_CONFIG",
      "Missing sensitivity policy.",
      "Pass a SensitivityPolicy as policy to createEvidenceStore.",
    );
  threshold(config);
  policy(config);
  const root = storeRoot(config, {}, rootFromConfig, true);
  const settings = Object.assign({}, config);
  const binding = bindRepo(selector, settings);
  const repoConfig = effective(settings, binding.repo);
  policy(repoConfig);
  const ops = reader(root, repoConfig, binding, {}, true);
  return {
    repo: binding.repo,
    findRefs: ops.findRefs,
    verifyRef: ops.verifyRef,
    verifyRun: ops.verifyRun,
  };
}

export function makeStore(
  config: StoreConfig,
  hooks: Hooks = {},
  rootFromConfig = false,
): EvidenceStore {
  requirePlatform();
  if ((config as Partial<StoreConfig> | undefined)?.policy == null)
    refuse(
      "EVIDENCE_CONFIG",
      "Missing sensitivity policy.",
      "Pass a SensitivityPolicy as policy to createEvidenceStore.",
    );
  threshold(config);
  policy(config);
  const root = storeRoot(config, hooks, rootFromConfig);
  const settings = Object.assign({}, config);
  return {
    metrics: async (scope) => metrics(root, settings, hooks, scope),
    size: (options) => boundary(() => hostSize(root, settings, options)),
    findRefs: (filter) => boundary(() => findRefs(root, settings, filter)),
    async prune(options) {
      const repos: import("./types.ts").PruneReport[] = [];
      for (const r of await maintainAll(root, settings, hooks, { ...options }, true)) {
        repos.push({
          repo: r.repo,
          applied: r.applied,
          removedRuns: r.removedRuns,
          removedBlobs: r.removedBlobs,
          removedStages: r.removedStages,
          removedQuarantineEntries: r.removedQuarantineEntries,
          removedPins: r.removedPins,
          removedReceipts: r.removedReceipts,
          reclaimedLogicalBytes: r.reclaimedLogicalBytes,
          reclaimedPhysicalBytes: r.reclaimedPhysicalBytes,
          hasMore: r.hasMore,
          issues: r.issues,
        });
      }
      return { repos };
    },
    async reconcile(options) {
      const repos: import("./types.ts").ReconcileReport[] = [];
      for (const r of await maintainAll(root, settings, hooks, { ...options }, false)) {
        repos.push({
          repo: r.repo,
          applied: r.applied,
          removedStages: r.removedStages,
          removedBlobs: r.removedBlobs,
          repairedPointers: r.repairedPointers,
          removedPointers: r.removedPointers,
          repairedReceipts: r.repairedReceipts,
          recoveredJournalEntries: r.recoveredJournalEntries,
          refreshedStatus: r.refreshedStatus,
          hasMore: r.hasMore,
          issues: r.issues,
        });
      }
      return { repos };
    },
    openRepo(selector) {
      const binding = bindRepo(selector, settings);
      const state = {
        root,
        config: effective(settings, binding.repo),
        hooks,
        binding,
        defaults: settings,
      };
      policy(state.config);
      return {
        ...reader(root, state.config, state.binding, hooks),
        repo: state.binding.repo,
        prune: (options) =>
          maintain(root, state.binding.repo, state.config, hooks, { ...options }, true),
        reconcile: (options) =>
          maintain(root, state.binding.repo, state.config, hooks, { ...options }, false),
        withDurableRun: (options, produce) => write(state, { ...options }, produce),
        import(options) {
          // Imported provenance lives in extensions, never in the current checkout.
          const source = { ...state, binding: { ...state.binding, worktree: null } };
          return importEntries(
            {
              repo: state.binding.repo,
              config: state.config,
              base: () => repoDir(root, state.binding.repo),
            },
            { ...options },
            {
              validate: (put) => validate(source, put, undefined),
              publish: (put, paths, spec) => write(source, put, async () => undefined, paths, spec),
            },
          );
        },
        putFiles: async (options, paths) => {
          const run = await write(state, options, async () => undefined, paths);
          return {
            runId: run.runId,
            directory: run.directory,
            manifest: run.manifest,
            warnings: run.warnings,
            ...(run.overCap === true ? { overCap: true } : {}),
          };
        },
      };
    },
  };
}

async function write<T>(
  state: State,
  options: PutOptions,
  produce: Producer<T>,
  paths?: string[],
  imported?: ImportSpec,
): Promise<CommittedRun & { result: T }> {
  const { root, config, hooks, binding } = state;
  const { repo } = binding;
  const { idempotencyKey: key, signal } = options;
  cancelled(signal);
  checkDir(root);
  const {
    limit,
    changeRequest,
    metadata,
    producer,
    pin: requestedPin,
    approvalReason,
  } = validate(state, options, imported === undefined ? paths : undefined);
  const requested =
    paths === undefined ? undefined : resolve(options.base ?? metadata.source.worktree ?? ".");
  // Inspect and copy through the real path, so a symlinked base cannot hide it.
  const putBase = requested === undefined ? undefined : realBase(requested);
  const approved = putBase !== undefined && options.approveSensitive === true;
  if (
    approved &&
    (paths?.length !== 1 || !named(putBase, paths[0]) || !(approvalReason ?? "").trim())
  )
    usage(
      "Invalid sensitivity approval.",
      "Supply one explicit file and a nonempty --reason (API: approvalReason) citing the owner's explicit approval for that file.",
    );
  const base = repoDir(root, repo);
  const stageName = "stage-" + randomUUID();
  const owner = {
    version: 1,
    ...currentOwner(),
    producer,
    ...(metadata.actor.agentRunId === undefined ? {} : { agentRunId: metadata.actor.agentRunId }),
  };
  const command =
    imported !== undefined ? "import" : paths === undefined ? "withDurableRun" : "put";
  // An import is the same request whenever its source digest matches.
  // Actor is provenance recorded in the manifest, not part of the request fingerprint.
  const request = fingerprint(
    JSON.stringify(
      imported !== undefined
        ? [command, repo, imported.sourceDigest]
        : canonical([
            command,
            repo,
            metadata.source,
            producer,
            requestedPin
              ? {
                  ref: requestedPin.ref,
                  reason: requestedPin.reason,
                  days: requestedPin.days,
                }
              : null,
            limit,
            options.commitOnError === true,
            options.extensions ?? {},
            approved,
            approved ? approvalReason : null,
            putBase ?? null,
            requested === undefined
              ? null
              : paths?.map((path) => relative(requested, resolve(requested, path))),
          ]),
    ),
  );
  const reservation =
    key === undefined
      ? undefined
      : await reserve(base, key, command, request, (effects) => recover(base, effects));
  const replayed = reservation?.replay;
  if (replayed) {
    if (imported !== undefined) imported.replayed = true;
    const { unfinished, manifest } = replayed;
    // The original attempt failed after publication. Finish its pointers and
    // pin before reporting success; the stage disappears once that is done.
    const left = stagePath(base, unfinished?.stage);
    if (unfinished !== undefined && left !== undefined && present(left))
      await locked(base, () => {
        index(base, manifest, unfinished.pin, true);
        discard(left);
      });
    if (replayed.failure !== undefined) throw producerFailed(replayed.runId, replayed.failure);
    return {
      runId: replayed.runId,
      directory: replayed.directory,
      manifest,
      warnings: [],
      result: replayed.result as T,
    };
  }
  reservation?.plan({ stage: stageName });

  const incoming = join(base, "incoming");
  const stage = join(incoming, stageName);
  const warnings: EvidenceWarning[] = [];
  let phase: "staging" | "published" | "done" = "staging";
  let failure: { error: unknown } | undefined;
  let planned: (Outcome & { pin: PinRecord | null }) | undefined;
  let stageCreated = false;
  let recorded: string | undefined;
  const counters = new Map<string, number>();
  let run: CommittedRun & { result: T };
  try {
    await hooks.checkpoint?.("receipt");
    await admit(root, repo, state.defaults, hooks, limit, warnings);
    const host = hostId(root);
    await hooks.checkpoint?.("preflight");
    mkdirSync(stage, { mode: 0o700 });
    stageCreated = true;
    const stageDir = identity(stage);
    const dir = subdir(stage, "files");
    writeRecord(join(stage, ".owner.json"), JSON.stringify(owner), "create");
    await hooks.checkpoint?.("stage");
    const extensions: Record<string, unknown> = { ...options.extensions };
    const sources =
      paths && requested !== undefined && putBase !== undefined
        ? await importFiles(dir, paths, limit, requested, putBase, hooks, imported?.links)
        : new Map<string, string>();
    let result!: T;
    try {
      result = await produce({
        dir,
        addExtension(k, v) {
          Object.defineProperty(extensions, k, { value: v, enumerable: true, configurable: true });
        },
      });
    } catch (error) {
      if (options.commitOnError !== true || paths) throw error;
      failure = { error };
    }
    let resultJson: string | undefined;
    if (key !== undefined && failure === undefined && result !== undefined) {
      const snapshot = snapshotResult(result);
      resultJson = snapshot.json;
      result = snapshot.copy as T;
    }
    cancelled(signal);
    // A lingering writer still holds the producer path; walk an unpredictable name.
    const walk = join(stage, "walk-" + randomUUID());
    identity(dir);
    renameSync(dir, walk);
    const committed = subdir(stage, "committed");
    const committedDir = identity(committed);
    const content = await ingest({
      config,
      hooks,
      base,
      stage: stageDir,
      walk,
      limit,
      approved,
      sources,
      signal,
      counters,
    });
    const tree = metadata.source.worktree;
    if (
      tree !== null &&
      putBase !== undefined &&
      (tree === putBase || putBase.startsWith(tree + "/"))
    )
      for (const file of content.files)
        if (file.sourcePath !== null) file.sourcePath = relative(tree, file.sourcePath);
    // An import keeps the bounded source time; the run ID and day bucket follow it.
    const published = Date.now();
    const now = imported?.createdAt ?? published;
    const id = runId(host, now);
    const targets = new Map(imported?.links?.links.map((link) => [link.path, link.target]));
    const files = content.files.map((file) => {
      const target = targets.get(file.path);
      if (target === undefined) return file;
      const { path, bytes, sha256, sourcePath } = file;
      return { path, bytes, sha256, sourcePath, kind: "link" as const, target };
    });
    const manifest: EvidenceManifestV2 = {
      version: 2,
      runId: id,
      originHostId: host,
      repo,
      ...metadata,
      producer,
      class: "durable",
      createdAt: new Date(now).toISOString(),
      retention: { policy: "default", maxBytesOverride: options.maxBytes ?? null },
      sensitivityOverride: { approved, reason: approved ? (approvalReason ?? null) : null },
      ...content,
      files,
      extensions,
      ...(imported === undefined
        ? {}
        : {
            import: {
              sourceDigest: imported.sourceDigest,
              importedAt: new Date(published).toISOString(),
            },
          }),
    };
    const pin = requestedPin ? plan(requestedPin, host, now, [id], metadata.actor) : null;
    const json = JSON.stringify(manifest);
    if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES)
      refuse(
        "EVIDENCE_INVALID_INPUT",
        "Evidence manifest exceeds the record limit.",
        "Split the run into smaller file sets or reduce extension metadata.",
      );
    const fd = openSync(join(committed, "manifest.json"), "wx", 0o400);
    try {
      writeFileSync(fd, json);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    flush(committed);
    await hooks.checkpoint?.("manifest");
    cancelled(signal);
    writeRecord(
      join(stage, ".intent.json"),
      JSON.stringify({
        version: 1,
        runId: id,
        pin,
        changeRequest,
        receipt: key === undefined ? null : fingerprint(key),
      }),
      "create",
    );
    // A keyed failure is recorded too, so a retry replays it instead of
    // publishing a second diagnostic run.
    const failed = failure === undefined ? undefined : { message: describeError(failure.error) };
    planned = { runId: id, resultJson, pin, ...(failed === undefined ? {} : { failure: failed }) };
    reservation?.plan({ stage: stageName, ...planned });
    const record = summary(manifest);
    recorded = id;
    writeRecord(
      join(subdir(base, "status-deltas"), id + ".json"),
      JSON.stringify({ ...record, stage: stageName }),
      "create",
    );
    pointer(base, "by-day", day(id), id, { ...record, stage: stageName });
    await hooks.checkpoint?.("day");
    // Recheck the key right before the irreversible rename, so a recovered
    // reservation never publishes.
    reservation?.plan({ stage: stageName, ...planned });
    checkChain([stageDir, committedDir]);
    const runs = join(base, "runs");
    const directory = join(runs, id);
    renameSync(committed, directory);
    phase = "published";
    flush(runs);
    flush(incoming);
    await hooks.checkpoint?.("published");
    await retryAbandoned(base, (held) =>
      index(
        base,
        manifest,
        pin,
        false,
        held,
        key === undefined ? warnings : undefined,
        hooks.onLinkClaim,
      ),
    );
    await hooks.checkpoint?.("indexed");
    reservation?.complete({
      runId: id,
      resultJson,
      ...(failed === undefined ? {} : { failure: failed }),
    });
    phase = "done";
    if (pin?.expiresAt === null)
      warnings.push({
        code: "EVIDENCE_PIN_NO_EXPIRY",
        message: "Pin " + pin.pinId + " never expires. Unpin it once the evidence is obsolete.",
      });
    run = {
      runId: id,
      directory,
      manifest: JSON.parse(json) as EvidenceManifestV2,
      warnings,
      result,
    };
  } catch (error) {
    if (
      stageCreated &&
      phase === "staging" &&
      (error as NodeJS.ErrnoException | null)?.code === "ENOENT" &&
      !present(stage)
    )
      refuse(
        "EVIDENCE_IO",
        "The evidence stage disappeared before publication: " + stage,
        "Retry the write; maintenance reclaimed a stage it considered abandoned.",
      );
    if (failure && error instanceof Error) Object.assign(error, { cause: failure.error });
    throw error;
  } finally {
    quietly(() => recordCounters(base, counters));
    // Cleanup never masks the primary error. A published attempt keeps its
    // stage and pending receipt so a retry or reconcile can finish indexing.
    if (phase === "staging") {
      quietly(() => reservation?.abandon());
      // The run never published, so its own day pointer and delta go too.
      if (recorded !== undefined) {
        const id = recorded;
        quietly(() => {
          rmSync(join(base, "links", "by-day", day(id), id + ".json"), { force: true });
          removeDelta(base, id);
        });
      }
      quietly(() => discard(stage));
    } else if (phase === "published" && reservation?.lost() !== true)
      quietly(() => {
        if (planned === undefined) reservation?.abandon();
        else
          reservation?.complete({
            runId: planned.runId,
            resultJson: planned.resultJson,
            ...(planned.failure === undefined ? {} : { failure: planned.failure }),
            unfinished: { stage: stageName, pin: planned.pin },
          });
      });
  }
  try {
    discard(stage);
  } catch (error) {
    warnings.push({
      code: "EVIDENCE_IO",
      message: "Stage " + stageName + " remains for reconcile: " + (error as Error).message,
    });
  }
  warnings.push(...(await settle(base, repo, config)));
  if (burst(root, repo, state.defaults, hooks, warnings)) run.overCap = true;
  if (failure) {
    const error = failure.error instanceof Error ? failure.error : new Error(String(failure.error));
    try {
      Object.assign(error, { runId: run.runId });
    } catch {
      throw Object.assign(producerFailed(run.runId, { message: describeError(failure.error) }), {
        cause: failure.error,
      });
    }
    throw error;
  }
  return run;
}
