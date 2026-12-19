import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  defaultReconciliationGraceSeconds,
  reconcileProjectResources,
  type ContainerEntry,
  type EvidenceRefEntry,
  type GitRegistrationEntry,
} from "./resource-reconcile.ts";
import {
  computeCheckoutId,
  listProjectResources,
  projectResourceDir,
  readResourceRecord,
  writeResourceRecord,
  type ResourceOwnerRecord,
  type ResourceRecordStatus,
} from "./resource-registry.ts";

function makeScratchDir(t: TestContext, prefix = "w7-4a-rec-"): string {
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

const commands = {
  inspectResource: "swarmready worktree resource inspect --config project.json",
};

const fixedNowMs = Date.parse("2026-12-19T12:00:00.000Z");

function makeRecord(
  scratch: string,
  name: string,
  overrides: Partial<ResourceOwnerRecord> = {},
): ResourceOwnerRecord {
  const repoCommon = join(scratch, "repo", ".git");
  const canonicalTarget = join(scratch, "worktrees", name);
  const adminDir = join(repoCommon, "worktrees", name);
  const checkoutId = computeCheckoutId(canonicalTarget, repoCommon);
  return {
    version: 1,
    projectId: "demo-app",
    checkoutId,
    repoCommon,
    canonicalTarget,
    adminDir,
    slot: 1,
    ports: { api: 4001, web: 5001 },
    configDigest: "d".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
    ...overrides,
  };
}

void test("WL-resource-orphan: missing checkout with active/preserved/orphan record, running container, or evidence ref reports orphan without mutating registry", (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");

  const activeRec = makeRecord(scratch, "wt-orphan-active", {
    slot: 1,
    ports: { api: 4001 },
    status: "active",
  });
  const preservedRec = makeRecord(scratch, "wt-orphan-preserved", {
    slot: 2,
    ports: { api: 4002 },
    status: "preserved-by-policy",
  });
  const orphanRec = makeRecord(scratch, "wt-orphan-marked", {
    slot: 3,
    ports: { api: 4003 },
    status: "orphan",
  });

  // Persist real durable records on disk (checkout dirs intentionally NOT created!).
  const w1 = writeResourceRecord({ stateRoot, record: activeRec });
  const w2 = writeResourceRecord({ stateRoot, record: preservedRec });
  const w3 = writeResourceRecord({ stateRoot, record: orphanRec });
  assert.equal(w1.ok, true);
  assert.equal(w2.ok, true);
  assert.equal(w3.ok, true);
  const beforeBytes1 = readFileSync(w1.path, "utf8");
  const beforeBytes2 = readFileSync(w2.path, "utf8");
  const beforeBytes3 = readFileSync(w3.path, "utf8");

  const listed = listProjectResources({ stateRoot, projectId: "demo-app" });
  assert.equal(listed.ok, true);

  const containerOnlyTarget = join(scratch, "worktrees", "wt-orphan-container");
  const evidenceOnlyTarget = join(scratch, "worktrees", "wt-orphan-evidence");

  const result = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: listed.records,
    invalidRecords: listed.invalidEntries,
    containers: [
      {
        id: "ctr-active-1",
        projectId: "demo-app",
        checkoutId: activeRec.checkoutId,
        canonicalTarget: activeRec.canonicalTarget,
        running: true,
      },
      {
        id: "ctr-unregistered-1",
        projectId: "demo-app",
        canonicalTarget: containerOnlyTarget,
        running: true,
      },
    ],
    evidenceRefs: [
      {
        checkoutId: activeRec.checkoutId,
        canonicalTarget: activeRec.canonicalTarget,
        path: join(scratch, "evidence", "active-run.json"),
        digestVerified: true,
      },
      {
        canonicalTarget: evidenceOnlyTarget,
        path: join(scratch, "evidence", "orphan-run.json"),
        digestVerified: true,
      },
    ],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mutated, false);
  assert.equal(result.counts.orphanLiveResources, 5);
  assert.equal(result.counts.healthy, 0);
  assert.equal(result.counts.total, 5);

  const byTarget = new Map(result.entries.map((e) => [e.canonicalTarget, e]));
  const activeEntry = byTarget.get(activeRec.canonicalTarget);
  assert.ok(activeEntry !== undefined);
  assert.equal(activeEntry.classification, "orphan-live-resources");
  assert.equal(activeEntry.reason, "resource-orphan");
  assert.equal(activeEntry.recordCount, 1);
  assert.deepEqual(activeEntry.recordCheckoutIds, [activeRec.checkoutId]);
  assert.deepEqual(activeEntry.recordStatuses, ["active"]);
  assert.equal(activeEntry.runningContainerCount, 1);
  assert.deepEqual(activeEntry.runningContainerIds, ["ctr-active-1"]);
  assert.equal(activeEntry.evidenceCount, 1);
  assert.equal(activeEntry.inspectCommand, commands.inspectResource);
  assert.ok(activeEntry.diagnostic.includes(commands.inspectResource));

  for (const [rec, status] of [
    [preservedRec, "preserved-by-policy"],
    [orphanRec, "orphan"],
  ] as [ResourceOwnerRecord, ResourceRecordStatus][]) {
    const entry = byTarget.get(rec.canonicalTarget);
    assert.ok(entry !== undefined);
    assert.equal(entry.classification, "orphan-live-resources");
    assert.equal(entry.reason, "resource-orphan");
    assert.deepEqual(entry.recordStatuses, [status]);
  }

  assert.equal(byTarget.get(containerOnlyTarget)?.classification, "orphan-live-resources");
  assert.equal(byTarget.get(evidenceOnlyTarget)?.classification, "orphan-live-resources");

  // Registry files on disk must be completely untouched and byte-identical.
  assert.equal(readFileSync(w1.path, "utf8"), beforeBytes1);
  assert.equal(readFileSync(w2.path, "utf8"), beforeBytes2);
  assert.equal(readFileSync(w3.path, "utf8"), beforeBytes3);
  assert.equal(
    readResourceRecord({ stateRoot, projectId: "demo-app", checkoutId: activeRec.checkoutId })
      .status,
    "found",
  );
});

void test("WL-prunable-registration: moved-aside and removed checkouts across grace period, running vs stopped containers, and durable records stay report-only", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = join(scratch, "repo", ".git");

  const healthyTarget = join(scratch, "worktrees", "wt-healthy");
  const withinGraceTarget = join(scratch, "worktrees", "wt-within-grace");
  const pastGraceCleanTarget = join(scratch, "worktrees", "wt-past-grace-clean");
  const pastGraceStoppedTarget = join(scratch, "worktrees", "wt-past-grace-stopped");
  const pastGraceRunningTarget = join(scratch, "worktrees", "wt-past-grace-running");
  const pastGracePreservedTarget = join(scratch, "worktrees", "wt-past-grace-preserved");
  const movedAsideTarget = join(scratch, "worktrees", "wt-moved-aside");
  const futureTimestampTarget = join(scratch, "worktrees", "wt-future-ts");

  const preservedRec = makeRecord(scratch, "wt-past-grace-preserved", {
    status: "preserved-by-policy",
  });

  const registrations: GitRegistrationEntry[] = [
    {
      path: healthyTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-healthy"),
      prunable: false,
    },
    {
      path: withinGraceTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-within-grace"),
      prunable: true,
      prunableReason: "gitdir file points to non-existent location",
      missingAtMs: fixedNowMs - 1_000_000,
    },
    {
      path: pastGraceCleanTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-past-grace-clean"),
      prunable: true,
      prunableReason: "gitdir file points to non-existent location",
      missingAtMs: fixedNowMs - 3_600_000,
    },
    {
      path: pastGraceStoppedTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-past-grace-stopped"),
      prunable: true,
      missingAtMs: fixedNowMs - 7_200_000,
    },
    {
      path: pastGraceRunningTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-past-grace-running"),
      prunable: true,
      missingAtMs: fixedNowMs - 7_200_000,
    },
    {
      path: pastGracePreservedTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-past-grace-preserved"),
      prunable: true,
      missingAtMs: fixedNowMs - 7_200_000,
    },
    {
      // Moved aside before Git updated prunable flag: checkout dir missing, no missingAtMs.
      path: movedAsideTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-moved-aside"),
      prunable: false,
    },
    {
      // Future missingAtMs must fail closed inside grace window even if graceSeconds were 0.
      path: futureTimestampTarget,
      repoCommon,
      adminDir: join(repoCommon, "worktrees", "wt-future-ts"),
      prunable: true,
      missingAtMs: fixedNowMs + 60_000,
    },
  ];

  const containers: ContainerEntry[] = [
    {
      id: "ctr-stopped-only",
      projectId: "demo-app",
      canonicalTarget: pastGraceStoppedTarget,
      running: false,
    },
    {
      id: "ctr-running-orphan",
      projectId: "demo-app",
      canonicalTarget: pastGraceRunningTarget,
      running: true,
    },
  ];

  const result = reconcileProjectResources({
    projectId: "demo-app",
    registrations,
    records: [preservedRec],
    containers,
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: (p) => p === healthyTarget,
    commands,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mutated, false);
  const byTarget = new Map(result.entries.map((e) => [e.canonicalTarget, e]));

  assert.equal(byTarget.get(healthyTarget)?.classification, "healthy");
  assert.equal(byTarget.get(healthyTarget)?.reason, undefined);

  const within = byTarget.get(withinGraceTarget);
  assert.ok(within !== undefined);
  assert.equal(within.classification, "prunable-within-grace");
  assert.equal(within.reason, "prunable-registration");
  assert.equal(within.missingAgeMs, 1_000_000);
  assert.equal(within.graceRemainingMs, 2_600_000);
  assert.ok(within.diagnostic.includes(commands.inspectResource));

  const clean = byTarget.get(pastGraceCleanTarget);
  assert.ok(clean !== undefined);
  assert.equal(clean.classification, "prunable-eligible-review");
  assert.equal(clean.reason, "prunable-registration");
  assert.equal(clean.graceRemainingMs, 0);

  // Stopped container alone does not block review classification, but IS reported in counts/IDs.
  const stopped = byTarget.get(pastGraceStoppedTarget);
  assert.ok(stopped !== undefined);
  assert.equal(stopped.classification, "prunable-eligible-review");
  assert.equal(stopped.stoppedContainerCount, 1);
  assert.deepEqual(stopped.stoppedContainerIds, ["ctr-stopped-only"]);

  // Running container and preserved-by-policy record BOTH force orphan-live-resources!
  assert.equal(byTarget.get(pastGraceRunningTarget)?.classification, "orphan-live-resources");
  assert.equal(byTarget.get(pastGraceRunningTarget)?.reason, "resource-orphan");
  assert.equal(byTarget.get(pastGracePreservedTarget)?.classification, "orphan-live-resources");
  assert.equal(byTarget.get(pastGracePreservedTarget)?.reason, "resource-orphan");

  // Moved-aside without missingAtMs stays safely within grace.
  assert.equal(byTarget.get(movedAsideTarget)?.classification, "prunable-within-grace");
  assert.equal(byTarget.get(futureTimestampTarget)?.classification, "prunable-within-grace");

  assert.equal(result.counts.healthy, 1);
  assert.equal(result.counts.prunableWithinGrace, 3);
  assert.equal(result.counts.prunableEligibleReview, 2);
  assert.equal(result.counts.orphanLiveResources, 2);
  assert.equal(result.counts.ownershipUnknown, 0);
});

void test("identity join handles unambiguous matches, ambiguous conflicts, duplicate registrations, corrupt registry entries, and pathExists errors", (t) => {
  const scratch = makeScratchDir(t);
  const stateRoot = join(scratch, "state");
  const repoA = join(scratch, "repo-a", ".git");
  const repoB = join(scratch, "repo-b", ".git");

  // Unambiguous join: registration omits repoCommon, durable record provides repoCommon + checkoutId.
  const joinTarget = join(scratch, "worktrees", "wt-join");
  const joinRec = makeRecord(scratch, "wt-join", {
    repoCommon: repoA,
    canonicalTarget: joinTarget,
    checkoutId: computeCheckoutId(joinTarget, repoA),
  });

  // Persist one valid record AND one corrupt file in real stateRoot to test listProjectResources join.
  assert.equal(writeResourceRecord({ stateRoot, record: joinRec }).ok, true);
  const projDir = projectResourceDir("demo-app", { stateRoot });
  const corruptFilename = "e".repeat(64) + ".json";
  writeFileSync(join(projDir, corruptFilename), "{corrupt-json", { mode: 0o600 });
  const listed = listProjectResources({ stateRoot, projectId: "demo-app" });
  assert.equal(listed.ok, true);
  assert.equal(listed.invalidEntries.length, 1);

  const dupTarget = join(scratch, "worktrees", "wt-dup-conflict");
  const errTarget = join(scratch, "worktrees", "wt-stat-error");

  const registrations: GitRegistrationEntry[] = [
    { path: joinTarget, prunable: false },
    { path: dupTarget, repoCommon: repoA, prunable: false },
    { path: dupTarget, repoCommon: repoB, prunable: false },
    { path: errTarget, repoCommon: repoA, prunable: false },
  ];

  const containers: ContainerEntry[] = [
    // Unmatchable: no checkoutId and no canonicalTarget
    { id: "ctr-no-owner", running: true },
    // Unmatched without projectId -> ownership-unknown
    {
      id: "ctr-no-project",
      canonicalTarget: join(scratch, "worktrees", "wt-stray"),
      running: true,
    },
    // Foreign project colliding with joinTarget -> ownership-unknown
    {
      id: "ctr-cross-project",
      projectId: "other-proj",
      canonicalTarget: joinTarget,
      running: true,
    },
    // Unrelated foreign project -> ignored cleanly
    {
      id: "ctr-other-unrelated",
      projectId: "other-proj",
      canonicalTarget: join(scratch, "other", "wt"),
      running: true,
    },
  ];

  const evidenceRefs: EvidenceRefEntry[] = [
    // Ambiguous: checkoutId belongs to joinRec, but canonicalTarget points elsewhere
    {
      checkoutId: joinRec.checkoutId,
      canonicalTarget: join(scratch, "worktrees", "wt-different"),
      path: join(scratch, "evidence", "conflict.json"),
    },
  ];

  // Also inject a raw corrupt record directly into records[]
  const corruptRecord = { version: 99, projectId: "demo-app" } as unknown as ResourceOwnerRecord;

  const result = reconcileProjectResources({
    projectId: "demo-app",
    registrations,
    records: [...listed.records, corruptRecord],
    invalidRecords: listed.invalidEntries,
    containers,
    evidenceRefs,
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: (p) => {
      if (p === errTarget) throw new Error("EACCES");
      return p === joinTarget || p === dupTarget;
    },
    commands,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mutated, false);
  assert.equal(result.counts.invalidRecords, 2);
  assert.equal(result.invalidRecords.length, 2);

  // joinTarget itself resolved cleanly and acquired checkoutId from the record!
  const joined = result.entries.find(
    (e) => e.canonicalTarget === joinTarget && e.classification === "healthy",
  );
  assert.ok(joined !== undefined);
  assert.equal(joined.checkoutId, joinRec.checkoutId);
  assert.equal(joined.recordCount, 1);

  // Unrelated other-proj container must NOT appear anywhere.
  assert.equal(
    result.entries.some((e) => e.containerIds.includes("ctr-other-unrelated")),
    false,
  );

  // Every ambiguous/corrupt/stat-failing item surfaced as ownership-unknown.
  const unknowns = result.entries.filter((e) => e.classification === "ownership-unknown");
  assert.ok(unknowns.length >= 7);
  for (const u of unknowns) {
    assert.equal(u.reason, "resource-ownership-unknown");
    assert.ok(u.diagnostic.includes(commands.inspectResource));
  }
  assert.equal(
    unknowns.some((u) => u.canonicalTarget === errTarget),
    true,
  );
  assert.equal(
    unknowns.some((u) => u.containerIds.includes("ctr-no-owner")),
    true,
  );
  assert.equal(
    unknowns.some((u) => u.containerIds.includes("ctr-no-project")),
    true,
  );
  assert.equal(
    unknowns.some((u) => u.containerIds.includes("ctr-cross-project")),
    true,
  );
  assert.equal(
    unknowns.some((u) => u.evidencePaths.includes(join(scratch, "evidence", "conflict.json"))),
    true,
  );
});

void test("reconcileProjectResources output ordering is deterministic and rejects invalid graceSeconds/nowMs cleanly", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = join(scratch, "repo", ".git");
  const regA: GitRegistrationEntry = {
    path: join(scratch, "worktrees", "wt-alpha"),
    repoCommon,
    prunable: false,
  };
  const regB: GitRegistrationEntry = {
    path: join(scratch, "worktrees", "wt-beta"),
    repoCommon,
    prunable: true,
    missingAtMs: fixedNowMs - 10_000,
  };
  const recZ = makeRecord(scratch, "wt-zeta");

  const forward = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [regA, regB],
    records: [recZ],
    containers: [],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    pathExists: (p) => p === regA.path,
    commands,
  });
  const reversed = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [regB, regA],
    records: [recZ],
    containers: [],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    pathExists: (p) => p === regA.path,
    commands,
  });

  assert.equal(forward.ok, true);
  assert.equal(reversed.ok, true);
  assert.equal(forward.graceSeconds, defaultReconciliationGraceSeconds);
  assert.deepEqual(forward.entries, reversed.entries);
  assert.deepEqual(forward.counts, reversed.counts);

  // Invalid graceSeconds values must be rejected cleanly with mutated: false.
  for (const badGrace of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: fixedNowMs,
      graceSeconds: badGrace,
      commands,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "reconcile-config-invalid");
    assert.equal(res.mutated, false);
    assert.ok(res.diagnostic.includes(commands.inspectResource));
  }

  // Invalid nowMs rejected cleanly.
  const badNow = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    containers: [],
    evidenceRefs: [],
    nowMs: Number.NaN,
    graceSeconds: 60,
    commands,
  });
  assert.equal(badNow.ok, false);
  assert.equal(badNow.reason, "reconcile-config-invalid");
  assert.equal(badNow.mutated, false);
});
