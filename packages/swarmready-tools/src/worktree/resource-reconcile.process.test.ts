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
  const evConflictTarget = join(scratch, "worktrees", "wt-ev-conflict");
  const evConflictRec = makeRecord(scratch, "wt-ev-conflict", {
    repoCommon: repoA,
    canonicalTarget: evConflictTarget,
    checkoutId: computeCheckoutId(evConflictTarget, repoA),
    slot: 2,
  });

  // Persist valid records AND one corrupt file in real stateRoot to test listProjectResources join.
  assert.equal(writeResourceRecord({ stateRoot, record: joinRec }).ok, true);
  assert.equal(writeResourceRecord({ stateRoot, record: evConflictRec }).ok, true);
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
    { path: evConflictTarget, prunable: false },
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
    // Ambiguous: checkoutId belongs to evConflictRec, but canonicalTarget points elsewhere;
    // both the evidence row and evConflictTarget must become ownership-unknown.
    {
      checkoutId: evConflictRec.checkoutId,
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
      return p === joinTarget || p === evConflictTarget || p === dupTarget;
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

  // evConflictTarget was hit by conflicting evidence and must NOT stay healthy.
  assert.equal(
    result.entries.find((e) => e.canonicalTarget === evConflictTarget)?.classification,
    "ownership-unknown",
  );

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
  for (const badGrace of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, null]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: fixedNowMs,
      graceSeconds: badGrace as unknown as number,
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

void test("B2 + F7: identity join and unknown keys are byte-identical under permutations of containers, records, evidence, and corrupt entries", (t) => {
  const scratch = makeScratchDir(t);
  const repoA = join(scratch, "repo-a", ".git");
  const repoB = join(scratch, "repo-b", ".git");
  const id1 = "1".repeat(64);
  const id2 = "2".repeat(64);

  // 1. Conflicting containers on prunable registration omitting repoCommon
  const ctrTarget = join(scratch, "worktrees", "wt-ctr-order");
  const c1: ContainerEntry = {
    id: "ctr-stopped",
    projectId: "demo-app",
    checkoutId: id1,
    canonicalTarget: ctrTarget,
    running: false,
  };
  const c2: ContainerEntry = {
    id: "ctr-running",
    projectId: "demo-app",
    checkoutId: id2,
    canonicalTarget: ctrTarget,
    running: true,
  };
  const cFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: ctrTarget, prunable: true, missingAtMs: fixedNowMs - 7_200_000 }],
    records: [],
    containers: [c1, c2],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  const cRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: ctrTarget, prunable: true, missingAtMs: fixedNowMs - 7_200_000 }],
    records: [],
    containers: [c2, c1],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(cFwd.ok, true);
  assert.equal(cRev.ok, true);
  assert.equal(cFwd.counts.prunableEligibleReview, 0);
  assert.equal(cFwd.counts.ownershipUnknown, 1);
  assert.equal(JSON.stringify(cFwd), JSON.stringify(cRev));

  // 2. Conflicting records on registration omitting repoCommon
  const recTarget = join(scratch, "worktrees", "wt-rec-order");
  const recA = makeRecord(scratch, "wt-rec-order", {
    repoCommon: repoA,
    canonicalTarget: recTarget,
    adminDir: join(repoA, "worktrees", "wt-rec-order"),
    checkoutId: computeCheckoutId(recTarget, repoA),
    slot: 1,
  });
  const recB = makeRecord(scratch, "wt-rec-order", {
    repoCommon: repoB,
    canonicalTarget: recTarget,
    adminDir: join(repoB, "worktrees", "wt-rec-order"),
    checkoutId: computeCheckoutId(recTarget, repoB),
    slot: 2,
  });
  const rFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: recTarget, prunable: false }],
    records: [recA, recB],
    containers: [],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => true,
    commands,
  });
  const rRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: recTarget, prunable: false }],
    records: [recB, recA],
    containers: [],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => true,
    commands,
  });
  assert.equal(rFwd.ok, true);
  assert.equal(rRev.ok, true);
  assert.equal(rFwd.counts.ownershipUnknown, 1);
  assert.equal(rFwd.counts.healthy, 0);
  assert.equal(JSON.stringify(rFwd), JSON.stringify(rRev));

  // 3. Conflicting evidence refs on registration omitting repoCommon
  const evTarget = join(scratch, "worktrees", "wt-ev-order");
  const ev1: EvidenceRefEntry = {
    checkoutId: id1,
    canonicalTarget: evTarget,
    path: join(scratch, "ev", "one.json"),
  };
  const ev2: EvidenceRefEntry = {
    checkoutId: id2,
    canonicalTarget: evTarget,
    path: join(scratch, "ev", "two.json"),
  };
  const eFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: evTarget, prunable: true, missingAtMs: fixedNowMs - 7_200_000 }],
    records: [],
    containers: [],
    evidenceRefs: [ev1, ev2],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  const eRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: evTarget, prunable: true, missingAtMs: fixedNowMs - 7_200_000 }],
    records: [],
    containers: [],
    evidenceRefs: [ev2, ev1],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(eFwd.ok, true);
  assert.equal(eRev.ok, true);
  assert.equal(eFwd.counts.ownershipUnknown, 1);
  assert.equal(JSON.stringify(eFwd), JSON.stringify(eRev));

  // 4. F7: Unknown entries have deterministic keys independent of input order
  const unk1: ContainerEntry = { id: "ctr-unk-a", running: true };
  const unk2: ContainerEntry = { id: "ctr-unk-b", running: false };
  const uFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    containers: [unk1, unk2],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  const uRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    containers: [unk2, unk1],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(uFwd.ok, true);
  assert.equal(uRev.ok, true);
  assert.equal(JSON.stringify(uFwd), JSON.stringify(uRev));
});

void test("B4: reconcileProjectResources rejects forged ResourceOwnerRecord checkoutId digest and never joins victim containers onto attacker target", (t) => {
  const scratch = makeScratchDir(t);
  const repoA = join(scratch, "repo-a", ".git");
  const victimTarget = join(scratch, "worktrees", "wt-victim");
  const otherTarget = join(scratch, "worktrees", "wt-other");
  const forgedId = computeCheckoutId(victimTarget, repoA);

  const forgedRec = makeRecord(scratch, "wt-other", {
    repoCommon: repoA,
    canonicalTarget: otherTarget,
    adminDir: join(repoA, "worktrees", "wt-other"),
    checkoutId: forgedId,
  });

  const res = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [forgedRec],
    containers: [{ id: "ctr-victim", projectId: "demo-app", checkoutId: forgedId, running: true }],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(res.ok, true);
  assert.equal(res.counts.invalidRecords, 1);
  assert.equal(res.counts.ownershipUnknown, 2);
  assert.equal(res.counts.orphanLiveResources, 0);
  // ctr-victim must NOT be joined onto wt-other, and forgedRec must NOT be attributed to ctr-victim's group!
  const joinedOther = res.entries.find(
    (e) => e.canonicalTarget === otherTarget && e.containerIds.includes("ctr-victim"),
  );
  assert.equal(joinedOther, undefined);
  const unknownOther = res.entries.find(
    (e) => e.canonicalTarget === otherTarget && e.classification === "ownership-unknown",
  );
  assert.ok(unknownOther !== undefined);
  assert.equal(unknownOther.containerCount, 0);
  assert.equal(unknownOther.recordCount, 1);
  const victimEntry = res.entries.find((e) => e.containerIds.includes("ctr-victim"));
  assert.ok(victimEntry !== undefined);
  assert.equal(victimEntry.classification, "ownership-unknown");
  assert.equal(victimEntry.canonicalTarget, undefined);
  assert.equal(victimEntry.recordCount, 0);
});

void test("F5 + F6: foreign-project collision blocks prunable-eligible-review, stopped containers are named in diagnostic, and unknown missingAtMs stays within grace at graceSeconds=0", (t) => {
  const scratch = makeScratchDir(t);
  const repoA = join(scratch, "repo-a", ".git");

  // F5: foreign-project container colliding with prunable registration past grace
  const collideTarget = join(scratch, "worktrees", "wt-prunable-collide");
  const collideRes = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      {
        path: collideTarget,
        repoCommon: repoA,
        prunable: true,
        missingAtMs: fixedNowMs - 7_200_000,
      },
    ],
    records: [],
    containers: [
      { id: "ctr-foreign", projectId: "other-proj", canonicalTarget: collideTarget, running: true },
    ],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(collideRes.ok, true);
  assert.equal(collideRes.counts.prunableEligibleReview, 0);
  assert.equal(collideRes.counts.ownershipUnknown, 2);

  // F6a: stoppedContainerCount is reported in prunable-eligible-review diagnostic
  const stoppedTarget = join(scratch, "worktrees", "wt-stopped-diag");
  const stoppedRes = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      {
        path: stoppedTarget,
        repoCommon: repoA,
        prunable: true,
        missingAtMs: fixedNowMs - 7_200_000,
      },
    ],
    records: [],
    containers: [
      { id: "ctr-stop-1", projectId: "demo-app", canonicalTarget: stoppedTarget, running: false },
    ],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 3600,
    pathExists: () => false,
    commands,
  });
  assert.equal(stoppedRes.ok, true);
  const stoppedEntry = stoppedRes.entries[0];
  assert.ok(stoppedEntry !== undefined);
  assert.equal(stoppedEntry.classification, "prunable-eligible-review");
  assert.match(stoppedEntry.diagnostic, /1 stopped container/u);

  // F6b: missingAtMs === undefined stays safely in prunable-within-grace even when graceSeconds === 0
  const zeroTarget = join(scratch, "worktrees", "wt-zero-unknown");
  const zeroRes = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: zeroTarget, repoCommon: repoA, prunable: true }],
    records: [],
    containers: [],
    evidenceRefs: [],
    nowMs: fixedNowMs,
    graceSeconds: 0,
    pathExists: () => false,
    commands,
  });
  assert.equal(zeroRes.ok, true);
  assert.equal(zeroRes.entries[0]?.classification, "prunable-within-grace");
});

void test("R3-3: conflicting container or evidence checkoutId/canonicalTarget marks all affected groups ownership-unknown", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = join(scratch, "repo", ".git");
  const prunableTarget = join(scratch, "worktrees", "wt-r3-prunable");
  const prunableId = computeCheckoutId(prunableTarget, repoCommon);

  // Exact rev675-r3 repro: prunable registration past grace + same-project running container
  // declaring matching checkoutId and conflicting canonicalTarget="/different".
  const containerPrunable = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      {
        path: prunableTarget,
        repoCommon,
        prunable: true,
        missingAtMs: 0,
      },
    ],
    records: [],
    containers: [
      {
        id: "ctr-conflict-running",
        projectId: "demo-app",
        checkoutId: prunableId,
        canonicalTarget: "/different",
        running: true,
      },
    ],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });
  assert.equal(containerPrunable.ok, true);
  assert.equal(containerPrunable.mutated, false);
  assert.equal(containerPrunable.counts.prunableEligibleReview, 0);
  assert.equal(containerPrunable.counts.healthy, 0);
  assert.equal(containerPrunable.counts.ownershipUnknown, 2);
  const regEntry = containerPrunable.entries.find((e) => e.canonicalTarget === prunableTarget);
  const ctrEntry = containerPrunable.entries.find((e) =>
    e.containerIds.includes("ctr-conflict-running"),
  );
  assert.ok(regEntry !== undefined);
  assert.ok(ctrEntry !== undefined);
  assert.equal(regEntry.classification, "ownership-unknown");
  assert.equal(regEntry.reason, "resource-ownership-unknown");
  assert.equal(ctrEntry.classification, "ownership-unknown");
  assert.equal(ctrEntry.reason, "resource-ownership-unknown");

  // Same conflict against a healthy registration must NOT leave registration healthy.
  const containerHealthy = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: prunableTarget, repoCommon, prunable: false }],
    records: [],
    containers: [
      {
        id: "ctr-conflict-healthy",
        projectId: "demo-app",
        checkoutId: prunableId,
        canonicalTarget: "/different",
        running: true,
      },
    ],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => true,
    commands,
  });
  assert.equal(containerHealthy.ok, true);
  assert.equal(containerHealthy.counts.healthy, 0);
  assert.equal(containerHealthy.counts.ownershipUnknown, 2);

  // Conflicting evidence reference against prunable registration past grace must NOT leave it prunable-eligible-review.
  const evidencePrunable = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: prunableTarget, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [],
    containers: [],
    evidenceRefs: [
      {
        checkoutId: prunableId,
        canonicalTarget: "/different",
        path: join(scratch, "evidence", "conflict-ev.json"),
      },
    ],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });
  assert.equal(evidencePrunable.ok, true);
  assert.equal(evidencePrunable.counts.prunableEligibleReview, 0);
  assert.equal(evidencePrunable.counts.ownershipUnknown, 2);

  // Conflict spanning TWO distinct registrations (checkoutId of A + canonicalTarget of B) marks BOTH ambiguous.
  const targetA = join(scratch, "worktrees", "wt-group-a");
  const targetB = join(scratch, "worktrees", "wt-group-b");
  const idA = computeCheckoutId(targetA, repoCommon);
  const twoGroup = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: targetA, repoCommon, prunable: true, missingAtMs: 0 },
      { path: targetB, repoCommon, prunable: false },
    ],
    records: [],
    containers: [
      {
        id: "ctr-cross-group",
        projectId: "demo-app",
        checkoutId: idA,
        canonicalTarget: targetB,
        running: true,
      },
    ],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: (p) => p === targetB,
    commands,
  });
  assert.equal(twoGroup.ok, true);
  assert.equal(twoGroup.counts.healthy, 0);
  assert.equal(twoGroup.counts.prunableEligibleReview, 0);
  assert.equal(
    twoGroup.entries.find((e) => e.canonicalTarget === targetA && e.registrationPresent)
      ?.classification,
    "ownership-unknown",
  );
  assert.equal(
    twoGroup.entries.find((e) => e.canonicalTarget === targetB && e.registrationPresent)
      ?.classification,
    "ownership-unknown",
  );
  assert.equal(
    twoGroup.entries.some(
      (e) => e.containerIds.includes("ctr-cross-group") && e.classification === "ownership-unknown",
    ),
    true,
  );
});

void test("R3-5: duplicate registrations preserve unknown missingAtMs conservatively in both orders", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = join(scratch, "repo", ".git");
  const target = join(scratch, "worktrees", "wt-r3-dup-missing");
  const withTimestamp: GitRegistrationEntry = {
    path: target,
    repoCommon,
    prunable: true,
    missingAtMs: 0,
  };
  const withoutTimestamp: GitRegistrationEntry = {
    path: target,
    repoCommon,
    prunable: true,
  };

  const fwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [withTimestamp, withoutTimestamp],
    records: [],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });
  const rev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [withoutTimestamp, withTimestamp],
    records: [],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });

  assert.equal(fwd.ok, true);
  assert.equal(rev.ok, true);
  assert.equal(fwd.mutated, false);
  assert.equal(fwd.counts.prunableEligibleReview, 0);
  assert.equal(fwd.counts.prunableWithinGrace, 1);
  const entry = fwd.entries[0];
  assert.ok(entry !== undefined);
  assert.equal(entry.classification, "prunable-within-grace");
  assert.equal(entry.duplicateRegistrations, true);
  assert.equal(entry.missingAtMs, undefined);
  assert.equal(entry.missingAgeMs, undefined);
  assert.equal(entry.graceRemainingMs, 1000);
  assert.equal(JSON.stringify(fwd), JSON.stringify(rev));

  // Also stays in prunable-within-grace when graceSeconds === 0.
  const zeroGrace = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [withTimestamp, withoutTimestamp],
    records: [],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 0,
    pathExists: () => false,
    commands,
  });
  assert.equal(zeroGrace.ok, true);
  assert.equal(zeroGrace.counts.prunableEligibleReview, 0);
  assert.equal(zeroGrace.counts.prunableWithinGrace, 1);
});

void test("rev675-final F1: rejected container or evidence entry with one valid matching key marks group ownership-unknown without attributing resource", () => {
  const target = "/w";
  const repoCommon = "/repo/.git";
  const checkoutId = computeCheckoutId(target, repoCommon);
  const prunableReg: GitRegistrationEntry = {
    path: target,
    repoCommon,
    prunable: true,
    missingAtMs: 0,
  };
  const healthyReg: GitRegistrationEntry = {
    path: target,
    repoCommon,
    prunable: false,
  };
  const inspectCommands = { inspectResource: "inspect" };

  // 1-4: Exact 4 reproduced variants from rev675-final against both prunable (past grace) and healthy registrations.
  const variants: readonly {
    readonly name: string;
    readonly containers: readonly ContainerEntry[];
    readonly evidenceRefs: readonly EvidenceRefEntry[];
    readonly expectContainerId?: string;
    readonly expectEvidencePath?: string;
  }[] = [
    {
      name: "running container valid checkoutId + invalid canonicalTarget",
      containers: [
        {
          id: "c",
          projectId: "demo-app",
          running: true,
          checkoutId,
          canonicalTarget: "relative",
        },
      ],
      evidenceRefs: [],
      expectContainerId: "c",
    },
    {
      name: "running container invalid checkoutId + valid canonicalTarget",
      containers: [
        {
          id: "c",
          projectId: "demo-app",
          running: true,
          checkoutId: "bad",
          canonicalTarget: target,
        },
      ],
      evidenceRefs: [],
      expectContainerId: "c",
    },
    {
      name: "evidence ref valid checkoutId + invalid canonicalTarget",
      containers: [],
      evidenceRefs: [
        {
          path: "/e",
          checkoutId,
          canonicalTarget: "relative",
        },
      ],
      expectEvidencePath: "/e",
    },
    {
      name: "evidence ref invalid checkoutId + valid canonicalTarget",
      containers: [],
      evidenceRefs: [
        {
          path: "/e",
          checkoutId: "bad",
          canonicalTarget: target,
        },
      ],
      expectEvidencePath: "/e",
    },
  ];

  for (const variant of variants) {
    for (const mode of ["prunable", "healthy"] as const) {
      const res = reconcileProjectResources({
        projectId: "demo-app",
        registrations: [mode === "prunable" ? prunableReg : healthyReg],
        records: [],
        containers: variant.containers,
        evidenceRefs: variant.evidenceRefs,
        nowMs: 100_000,
        graceSeconds: 1,
        pathExists: () => mode === "healthy",
        commands: inspectCommands,
      });

      assert.equal(res.ok, true, `${variant.name} (${mode})`);
      assert.equal(res.mutated, false, `${variant.name} (${mode})`);
      assert.equal(res.counts.prunableEligibleReview, 0, `${variant.name} (${mode})`);
      assert.equal(res.counts.healthy, 0, `${variant.name} (${mode})`);
      assert.equal(res.counts.ownershipUnknown, 2, `${variant.name} (${mode})`);

      const regEntry = res.entries.find((e) => e.registrationPresent);
      assert.ok(regEntry !== undefined, `${variant.name} (${mode})`);
      assert.equal(regEntry.classification, "ownership-unknown", `${variant.name} (${mode})`);
      assert.equal(regEntry.reason, "resource-ownership-unknown", `${variant.name} (${mode})`);
      assert.equal(regEntry.containerCount, 0, `${variant.name} (${mode})`);
      assert.equal(regEntry.evidenceCount, 0, `${variant.name} (${mode})`);
      assert.equal(
        regEntry.diagnostic.includes("no live owned resources"),
        false,
        `${variant.name} (${mode})`,
      );
      assert.ok(regEntry.diagnostic.includes("inspect"), `${variant.name} (${mode})`);

      const rejectedEntry = res.entries.find((e) => !e.registrationPresent);
      assert.ok(rejectedEntry !== undefined, `${variant.name} (${mode})`);
      assert.equal(rejectedEntry.classification, "ownership-unknown", `${variant.name} (${mode})`);
      assert.equal(rejectedEntry.reason, "resource-ownership-unknown", `${variant.name} (${mode})`);
      if (variant.expectContainerId !== undefined) {
        assert.deepEqual(rejectedEntry.containerIds, [variant.expectContainerId]);
      }
      if (variant.expectEvidencePath !== undefined) {
        assert.deepEqual(rejectedEntry.evidencePaths, [variant.expectEvidencePath]);
      }
    }
  }
});

void test("rev675-final F1 edge cases: stopped, foreign-project, and missing id/path rejected entries mark matching groups ambiguous deterministically", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = join(scratch, "repo", ".git");
  const targetA = join(scratch, "worktrees", "wt-f1-a");
  const targetB = join(scratch, "worktrees", "wt-f1-b");
  const idA = computeCheckoutId(targetA, repoCommon);
  const idB = computeCheckoutId(targetB, repoCommon);

  const edgeCases: readonly {
    readonly name: string;
    readonly containers: readonly ContainerEntry[];
    readonly evidenceRefs: readonly EvidenceRefEntry[];
  }[] = [
    {
      name: "stopped container valid checkoutId + invalid canonicalTarget",
      containers: [
        {
          id: "ctr-stopped-bad-target",
          projectId: "demo-app",
          running: false,
          checkoutId: idA,
          canonicalTarget: "relative",
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "stopped container invalid checkoutId + valid canonicalTarget",
      containers: [
        {
          id: "ctr-stopped-bad-id",
          projectId: "demo-app",
          running: false,
          checkoutId: "bad",
          canonicalTarget: targetA + "/",
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "foreign-project container valid checkoutId + invalid canonicalTarget",
      containers: [
        {
          id: "ctr-foreign-bad-target",
          projectId: "other-proj",
          running: false,
          checkoutId: idA,
          canonicalTarget: "relative",
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "foreign-project container invalid checkoutId + valid canonicalTarget",
      containers: [
        {
          id: "ctr-foreign-bad-id",
          projectId: "other-proj",
          running: true,
          checkoutId: "bad",
          canonicalTarget: targetA,
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "missing container id with valid checkoutId (same project)",
      containers: [
        {
          id: "",
          projectId: "demo-app",
          running: false,
          checkoutId: idA,
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "missing container id with valid canonicalTarget (foreign project)",
      containers: [
        {
          id: "",
          projectId: "other-proj",
          running: true,
          canonicalTarget: targetA,
        },
      ],
      evidenceRefs: [],
    },
    {
      name: "missing evidence path with valid checkoutId",
      containers: [],
      evidenceRefs: [
        {
          path: "",
          checkoutId: idA,
        },
      ],
    },
    {
      name: "missing evidence path with valid canonicalTarget",
      containers: [],
      evidenceRefs: [
        {
          path: "",
          canonicalTarget: targetA,
        },
      ],
    },
  ];

  for (const edge of edgeCases) {
    for (const mode of ["prunable", "healthy"] as const) {
      const res = reconcileProjectResources({
        projectId: "demo-app",
        registrations: [
          mode === "prunable"
            ? { path: targetA, repoCommon, prunable: true, missingAtMs: 0 }
            : { path: targetA, repoCommon, prunable: false },
        ],
        records: [],
        containers: edge.containers,
        evidenceRefs: edge.evidenceRefs,
        nowMs: 100_000,
        graceSeconds: 1,
        pathExists: () => mode === "healthy",
        commands,
      });

      assert.equal(res.ok, true, `${edge.name} (${mode})`);
      assert.equal(res.counts.prunableEligibleReview, 0, `${edge.name} (${mode})`);
      assert.equal(res.counts.healthy, 0, `${edge.name} (${mode})`);
      assert.equal(res.counts.ownershipUnknown, 2, `${edge.name} (${mode})`);
      const regEntry = res.entries.find((e) => e.registrationPresent);
      assert.ok(regEntry !== undefined, `${edge.name} (${mode})`);
      assert.equal(regEntry.classification, "ownership-unknown", `${edge.name} (${mode})`);
      assert.equal(regEntry.containerCount, 0, `${edge.name} (${mode})`);
      assert.equal(regEntry.evidenceCount, 0, `${edge.name} (${mode})`);
    }
  }

  // Missing id carrying valid checkoutId for A and valid canonicalTarget for B marks BOTH groups ambiguous.
  const crossRejected = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: targetA, repoCommon, prunable: true, missingAtMs: 0 },
      { path: targetB, repoCommon, prunable: false },
    ],
    records: [],
    containers: [
      {
        id: "",
        projectId: "demo-app",
        running: false,
        checkoutId: idA,
        canonicalTarget: targetB,
      },
    ],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: (p) => p === targetB,
    commands,
  });
  assert.equal(crossRejected.ok, true);
  assert.equal(crossRejected.counts.prunableEligibleReview, 0);
  assert.equal(crossRejected.counts.healthy, 0);
  assert.equal(crossRejected.counts.ownershipUnknown, 3);

  // Order-independence under permutations of multiple rejected containers and evidence refs.
  const c1: ContainerEntry = {
    id: "ctr-perm-1",
    projectId: "demo-app",
    running: true,
    checkoutId: idA,
    canonicalTarget: "relative",
  };
  const c2: ContainerEntry = {
    id: "ctr-perm-2",
    projectId: "other-proj",
    running: false,
    checkoutId: "bad",
    canonicalTarget: targetA,
  };
  const c3: ContainerEntry = {
    id: "",
    projectId: "demo-app",
    running: false,
    checkoutId: idB,
    canonicalTarget: targetA,
  };
  const e1: EvidenceRefEntry = {
    path: "/ev/1.json",
    checkoutId: idA,
    canonicalTarget: "relative",
  };
  const e2: EvidenceRefEntry = {
    path: "",
    canonicalTarget: targetB,
  };

  const fwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: targetA, repoCommon, prunable: true, missingAtMs: 0 },
      { path: targetB, repoCommon, prunable: true, missingAtMs: 0 },
    ],
    records: [],
    containers: [c1, c2, c3],
    evidenceRefs: [e1, e2],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });
  const rev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: targetB, repoCommon, prunable: true, missingAtMs: 0 },
      { path: targetA, repoCommon, prunable: true, missingAtMs: 0 },
    ],
    records: [],
    containers: [c3, c2, c1],
    evidenceRefs: [e2, e1],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands,
  });
  assert.equal(fwd.ok, true);
  assert.equal(rev.ok, true);
  assert.equal(fwd.counts.prunableEligibleReview, 0);
  assert.equal(fwd.counts.healthy, 0);
  assert.equal(fwd.counts.ownershipUnknown, 7);
  assert.equal(JSON.stringify(fwd), JSON.stringify(rev));
});

void test("rev680-r1 F1: corrupt invalidRecords filename and rejected records mark matching registrations ownership-unknown without attributing records", (t) => {
  const scratch = makeScratchDir(t);
  const repoCommon = "/repo/.git";
  const targetW = "/w";
  const targetB = "/b";
  const targetControl = "/control";
  const checkoutIdW = computeCheckoutId(targetW, repoCommon);
  const checkoutIdB = computeCheckoutId(targetB, repoCommon);
  const inspectCommands = { inspectResource: "inspect" };

  // Control: valid active record on prunable registration yields orphan-live-resources.
  const validRecW: ResourceOwnerRecord = {
    version: 1,
    projectId: "demo-app",
    checkoutId: checkoutIdW,
    repoCommon,
    canonicalTarget: targetW,
    adminDir: "/repo/.git/worktrees/w",
    slot: 1,
    ports: { api: 4001 },
    configDigest: "d".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
  };
  const controlValid = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [validRecW],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(controlValid.ok, true);
  assert.equal(controlValid.counts.orphanLiveResources, 1);
  assert.equal(controlValid.counts.prunableEligibleReview, 0);

  // 1. Corrupt invalidRecords filename matching checkoutId + ".json", tested against prunable & healthy + unrelated control checkout.
  for (const mode of ["prunable", "healthy"] as const) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [
        mode === "prunable"
          ? { path: targetW, repoCommon, prunable: true, missingAtMs: 0 }
          : { path: targetW, repoCommon, prunable: false },
        mode === "prunable"
          ? { path: targetControl, repoCommon, prunable: true, missingAtMs: 0 }
          : { path: targetControl, repoCommon, prunable: false },
      ],
      records: [],
      invalidRecords: [{ filename: checkoutIdW + ".json", detail: "invalid JSON" }],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 1,
      pathExists: () => mode === "healthy",
      commands: inspectCommands,
    });
    assert.equal(res.ok, true, `corrupt invalidRecords (${mode})`);
    assert.equal(res.mutated, false, `corrupt invalidRecords (${mode})`);
    assert.equal(res.counts.invalidRecords, 1, `corrupt invalidRecords (${mode})`);
    assert.equal(res.counts.ownershipUnknown, 2, `corrupt invalidRecords (${mode})`);
    assert.equal(
      res.counts.prunableEligibleReview,
      mode === "prunable" ? 1 : 0,
      `corrupt invalidRecords (${mode})`,
    );
    assert.equal(
      res.counts.healthy,
      mode === "healthy" ? 1 : 0,
      `corrupt invalidRecords (${mode})`,
    );

    const entryW = res.entries.find((e) => e.canonicalTarget === targetW && e.registrationPresent);
    assert.ok(entryW !== undefined, `corrupt invalidRecords (${mode})`);
    assert.equal(entryW.classification, "ownership-unknown", `corrupt invalidRecords (${mode})`);
    assert.equal(entryW.reason, "resource-ownership-unknown", `corrupt invalidRecords (${mode})`);
    assert.equal(entryW.recordCount, 0, `corrupt invalidRecords (${mode})`);
    assert.equal(entryW.diagnostic.includes("no live owned resources"), false);

    const entryControl = res.entries.find(
      (e) => e.canonicalTarget === targetControl && e.registrationPresent,
    );
    assert.ok(entryControl !== undefined, `corrupt invalidRecords (${mode})`);
    assert.equal(
      entryControl.classification,
      mode === "prunable" ? "prunable-eligible-review" : "healthy",
      `corrupt invalidRecords (${mode})`,
    );
  }

  // Non-exact filenames must NOT extract a checkoutId or taint /w.
  for (const badFilename of [
    checkoutIdW + ".json.bak",
    "/nested/" + checkoutIdW + ".json",
    checkoutIdW.toUpperCase() + ".json",
    ".tmp-res-" + checkoutIdW + ".json",
    checkoutIdW,
    "unexpected.txt",
  ]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
      records: [],
      invalidRecords: [{ filename: badFilename, detail: "unexpected file" }],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(res.ok, true, badFilename);
    assert.equal(res.counts.ownershipUnknown, 1, badFilename);
    assert.equal(res.counts.prunableEligibleReview, 1, badFilename);
  }

  // 2. Rejected records across all three rejection branches (mismatched digest, foreign project, invalid schema/status).
  const rejectedVariants: readonly {
    readonly name: string;
    readonly record: ResourceOwnerRecord;
    readonly alsoTaintsB?: boolean;
  }[] = [
    {
      name: "mismatched checkoutId (record for /w with /b digest)",
      record: { ...validRecW, checkoutId: checkoutIdB },
      alsoTaintsB: true,
    },
    {
      name: "different projectId with valid checkoutId",
      record: { ...validRecW, projectId: "other-proj" },
    },
    {
      name: "invalid status with valid checkoutId and canonicalTarget",
      record: { ...validRecW, status: "corrupted" as unknown as ResourceRecordStatus },
    },
    {
      name: "invalid canonicalTarget with valid checkoutId only",
      record: { ...validRecW, canonicalTarget: "relative/path" },
    },
    {
      name: "invalid checkoutId with valid canonicalTarget only",
      record: { ...validRecW, checkoutId: "not-a-sha256" },
    },
  ];

  for (const variant of rejectedVariants) {
    for (const mode of ["prunable", "healthy"] as const) {
      const registrations: GitRegistrationEntry[] = [
        mode === "prunable"
          ? { path: targetW, repoCommon, prunable: true, missingAtMs: 0 }
          : { path: targetW, repoCommon, prunable: false },
        mode === "prunable"
          ? { path: targetControl, repoCommon, prunable: true, missingAtMs: 0 }
          : { path: targetControl, repoCommon, prunable: false },
        ...(variant.alsoTaintsB === true
          ? [
              mode === "prunable"
                ? { path: targetB, repoCommon, prunable: true, missingAtMs: 0 }
                : { path: targetB, repoCommon, prunable: false },
            ]
          : []),
      ];

      const res = reconcileProjectResources({
        projectId: "demo-app",
        registrations,
        records: [variant.record],
        containers: [],
        evidenceRefs: [],
        nowMs: 100_000,
        graceSeconds: 1,
        pathExists: () => mode === "healthy",
        commands: inspectCommands,
      });

      assert.equal(res.ok, true, `${variant.name} (${mode})`);
      assert.equal(res.mutated, false, `${variant.name} (${mode})`);
      assert.equal(res.counts.invalidRecords, 1, `${variant.name} (${mode})`);
      assert.equal(
        res.counts.prunableEligibleReview,
        mode === "prunable" ? 1 : 0,
        `${variant.name} (${mode})`,
      );
      assert.equal(res.counts.healthy, mode === "healthy" ? 1 : 0, `${variant.name} (${mode})`);

      const entryW = res.entries.find(
        (e) => e.canonicalTarget === targetW && e.registrationPresent,
      );
      assert.ok(entryW !== undefined, `${variant.name} (${mode})`);
      assert.equal(entryW.classification, "ownership-unknown", `${variant.name} (${mode})`);
      assert.equal(entryW.recordCount, 0, `${variant.name} (${mode})`);
      assert.equal(entryW.diagnostic.includes("no live owned resources"), false);

      if (variant.alsoTaintsB === true) {
        const entryB = res.entries.find(
          (e) => e.canonicalTarget === targetB && e.registrationPresent,
        );
        assert.ok(entryB !== undefined, `${variant.name} (${mode})`);
        assert.equal(entryB.classification, "ownership-unknown", `${variant.name} (${mode})`);
        assert.equal(entryB.recordCount, 0, `${variant.name} (${mode})`);
      }

      const entryControl = res.entries.find(
        (e) => e.canonicalTarget === targetControl && e.registrationPresent,
      );
      assert.ok(entryControl !== undefined, `${variant.name} (${mode})`);
      assert.equal(
        entryControl.classification,
        mode === "prunable" ? "prunable-eligible-review" : "healthy",
        `${variant.name} (${mode})`,
      );
    }
  }

  // 3. Safe own-property extraction: inherited properties and throwing getters never invoke getters or taint /w.
  let safeGetterCalls = 0;
  const protoWithKeys = { checkoutId: checkoutIdW, canonicalTarget: targetW };
  const inheritedRecord = Object.create(protoWithKeys) as unknown as ResourceOwnerRecord;
  const getterRecord = Object.defineProperties(
    {},
    {
      checkoutId: {
        enumerable: true,
        get() {
          safeGetterCalls += 1;
          throw new Error("getter must not run");
        },
      },
      canonicalTarget: {
        enumerable: true,
        get() {
          safeGetterCalls += 1;
          throw new Error("getter must not run");
        },
      },
    },
  ) as unknown as ResourceOwnerRecord;
  const safeRes = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [inheritedRecord, getterRecord],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(safeGetterCalls, 0);
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.counts.invalidRecords, 2);
  assert.equal(safeRes.counts.prunableEligibleReview, 1);

  // 4. Order-independence across corrupt invalidRecords and rejected records.
  const localRec = makeRecord(scratch, "wt-perm-rec", {
    status: "bad" as unknown as ResourceRecordStatus,
  });
  const localInvalid = { filename: localRec.checkoutId + ".json", detail: "truncated" };
  const permFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      {
        path: localRec.canonicalTarget,
        repoCommon: localRec.repoCommon,
        prunable: true,
        missingAtMs: 0,
      },
      { path: targetW, repoCommon, prunable: true, missingAtMs: 0 },
    ],
    records: [localRec, { ...validRecW, projectId: "other-proj" }],
    invalidRecords: [localInvalid, { filename: checkoutIdW + ".json", detail: "invalid JSON" }],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  const permRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: targetW, repoCommon, prunable: true, missingAtMs: 0 },
      {
        path: localRec.canonicalTarget,
        repoCommon: localRec.repoCommon,
        prunable: true,
        missingAtMs: 0,
      },
    ],
    records: [{ ...validRecW, projectId: "other-proj" }, localRec],
    invalidRecords: [{ filename: checkoutIdW + ".json", detail: "invalid JSON" }, localInvalid],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(permFwd.ok, true);
  assert.equal(permRev.ok, true);
  assert.equal(permFwd.counts.prunableEligibleReview, 0);
  assert.equal(JSON.stringify(permFwd), JSON.stringify(permRev));
});

void test("rev680-r1 N1: groups sharing a checkoutId emit unique, deterministic per-target keys in both input orders", () => {
  const checkoutId = computeCheckoutId("/w", "/repo/.git");
  const inspectCommands = { inspectResource: "inspect" };

  // 1. Exact rev680-r1 repro: two orphan evidence refs with same checkoutId and distinct canonicalTargets.
  const evA: EvidenceRefEntry = { checkoutId, canonicalTarget: "/a", path: "/e1" };
  const evB: EvidenceRefEntry = { checkoutId, canonicalTarget: "/b", path: "/e2" };
  const evFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    invalidRecords: [],
    containers: [],
    evidenceRefs: [evA, evB],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  const evRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    invalidRecords: [],
    containers: [],
    evidenceRefs: [evB, evA],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });

  assert.equal(evFwd.ok, true);
  assert.equal(evRev.ok, true);
  assert.equal(evFwd.counts.total, 4);
  assert.equal(evFwd.counts.ownershipUnknown, 4);
  const evKeys = evFwd.entries.map((e) => e.key);
  assert.equal(new Set(evKeys).size, evKeys.length);
  assert.equal(evKeys.includes("target:/a"), true);
  assert.equal(evKeys.includes("target:/b"), true);
  assert.equal(JSON.stringify(evFwd), JSON.stringify(evRev));

  // 2. Two orphan project-owned containers sharing checkoutId across distinct canonicalTargets.
  const ctrA: ContainerEntry = {
    id: "ctr-a",
    projectId: "demo-app",
    checkoutId,
    canonicalTarget: "/a",
    running: true,
  };
  const ctrB: ContainerEntry = {
    id: "ctr-b",
    projectId: "demo-app",
    checkoutId,
    canonicalTarget: "/b",
    running: true,
  };
  const ctrFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    containers: [ctrA, ctrB],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  const ctrRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [],
    records: [],
    containers: [ctrB, ctrA],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(ctrFwd.ok, true);
  assert.equal(ctrRev.ok, true);
  assert.equal(ctrFwd.counts.total, 4);
  assert.equal(ctrFwd.counts.ownershipUnknown, 4);
  assert.equal(new Set(ctrFwd.entries.map((e) => e.key)).size, ctrFwd.entries.length);
  assert.equal(JSON.stringify(ctrFwd), JSON.stringify(ctrRev));

  // 3. Two base registrations omitting repoCommon that resolve to the same shared checkoutId via evidenceRefs.
  const regFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: "/a", prunable: false },
      { path: "/b", prunable: false },
    ],
    records: [],
    containers: [],
    evidenceRefs: [evA, evB],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => true,
    commands: inspectCommands,
  });
  const regRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [
      { path: "/b", prunable: false },
      { path: "/a", prunable: false },
    ],
    records: [],
    containers: [],
    evidenceRefs: [evB, evA],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => true,
    commands: inspectCommands,
  });
  assert.equal(regFwd.ok, true);
  assert.equal(regRev.ok, true);
  assert.equal(regFwd.counts.healthy, 0);
  assert.equal(regFwd.counts.ownershipUnknown, 4);
  assert.equal(new Set(regFwd.entries.map((e) => e.key)).size, regFwd.entries.length);
  assert.equal(JSON.stringify(regFwd), JSON.stringify(regRev));
});

void test("rev680-r2 F1: rejects accessors without invoking getters, toJSON, or prototype conversion across all inputs and permutations", () => {
  const targetW = "/w";
  const repoCommon = "/repo/.git";
  const checkoutIdW = computeCheckoutId(targetW, repoCommon);
  const inspectCommands = { inspectResource: "inspect" };
  const validBaseRecord: ResourceOwnerRecord = {
    version: 1,
    projectId: "demo-app",
    checkoutId: checkoutIdW,
    repoCommon,
    canonicalTarget: targetW,
    adminDir: "/repo/.git/worktrees/w",
    slot: 1,
    ports: { web: 3001 },
    configDigest: "d".repeat(64),
    status: "active",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    allocatedBy: "worktree-resource",
  };

  // 1. Exact rev680-r2 repro in both orders, both without and with valid version/projectId.
  for (const withHeader of [false, true]) {
    const outputs: string[] = [];
    for (const reverse of [false, true]) {
      let getterCalls = 0;
      const b: Record<string, unknown> = { checkoutId: checkoutIdW };
      const a: Record<string, unknown> = withHeader ? { version: 1, projectId: "demo-app" } : {};
      Object.defineProperty(a, "checkoutId", {
        enumerable: true,
        get() {
          getterCalls += 1;
          delete b["checkoutId"];
          throw new Error("getter must not run");
        },
      });
      const res = reconcileProjectResources({
        projectId: "demo-app",
        registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
        records: (reverse ? [b, a] : [a, b]) as unknown as ResourceOwnerRecord[],
        containers: [],
        evidenceRefs: [],
        nowMs: 100_000,
        graceSeconds: 1,
        pathExists: () => false,
        commands: inspectCommands,
      });
      assert.equal(getterCalls, 0, `withHeader=${String(withHeader)} reverse=${String(reverse)}`);
      assert.equal(res.ok, true);
      assert.equal(
        res.counts.prunableEligibleReview,
        0,
        `withHeader=${String(withHeader)} reverse=${String(reverse)}`,
      );
      assert.equal(res.counts.invalidRecords, 2);
      const entryW = res.entries.find(
        (e) => e.canonicalTarget === targetW && e.registrationPresent,
      );
      assert.ok(entryW !== undefined);
      assert.equal(entryW.classification, "ownership-unknown");
      assert.equal(entryW.recordCount, 0);
      outputs.push(JSON.stringify(res));
    }
    assert.equal(outputs[0], outputs[1], `withHeader=${String(withHeader)} order-independent`);
  }

  // 2. Null-prototype record with throwing getter must not throw TypeError from String(value) or invoke getter.
  let nullProtoGetterCalls = 0;
  const nullProtoRec = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(nullProtoRec, "checkoutId", {
    enumerable: true,
    get() {
      nullProtoGetterCalls += 1;
      throw new Error("null-proto getter must not run");
    },
  });
  const nullProtoRes = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [nullProtoRec as unknown as ResourceOwnerRecord],
    containers: [],
    evidenceRefs: [],
    nowMs: 100_000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(nullProtoGetterCalls, 0);
  assert.equal(nullProtoRes.ok, true);
  assert.equal(nullProtoRes.counts.invalidRecords, 1);
  assert.equal(nullProtoRes.counts.prunableEligibleReview, 1);

  // 3. Nested accessor (in record.ports) and top-level sibling accessor must reject record,
  //    never invoke getters, and preserve valid own data checkoutId/canonicalTarget for Pass 4d.
  let nestedGetterCalls = 0;
  const nestedPorts = Object.defineProperty({ api: 3002 }, "web", {
    enumerable: true,
    get() {
      nestedGetterCalls += 1;
      return 3001;
    },
  });
  const recWithNestedAccessor = {
    ...validBaseRecord,
    ports: nestedPorts,
  } as unknown as ResourceOwnerRecord;

  const recWithSiblingAccessor = Object.defineProperty({ ...validBaseRecord }, "status", {
    enumerable: true,
    get() {
      nestedGetterCalls += 1;
      return "active";
    },
  }) as unknown as ResourceOwnerRecord;

  for (const candidate of [recWithNestedAccessor, recWithSiblingAccessor]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
      records: [candidate],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(nestedGetterCalls, 0);
    assert.equal(res.ok, true);
    assert.equal(res.counts.invalidRecords, 1);
    assert.equal(res.counts.prunableEligibleReview, 0);
    const entryW = res.entries.find((e) => e.canonicalTarget === targetW && e.registrationPresent);
    assert.ok(entryW !== undefined);
    assert.equal(entryW.classification, "ownership-unknown");
    assert.equal(entryW.recordCount, 0);
  }

  // 4. Trapped toJSON / Symbol.toPrimitive / toString / valueOf and getters on registrations,
  //    containers, evidenceRefs, invalidRecords, and rejected records must never fire (0 calls)
  //    and produce identical output in both permutations.
  const makeTrappedInputs = () => {
    let calls = 0;
    const bump = () => {
      calls += 1;
      return "trapped";
    };
    const trappedValue = {
      toJSON: bump,
      toString: bump,
      valueOf: bump,
      [Symbol.toPrimitive]: bump,
    };

    const recTrapped = {
      checkoutId: checkoutIdW,
      toJSON: bump,
      toString: bump,
      valueOf: bump,
      [Symbol.toPrimitive]: bump,
      nested: trappedValue,
    } as unknown as ResourceOwnerRecord;

    const regTrapped = Object.defineProperties(
      { path: "relative/bad", prunable: true, missingAtMs: trappedValue },
      {
        prunableReason: {
          enumerable: true,
          get() {
            calls += 1;
            return "bad";
          },
        },
        toJSON: { value: bump },
      },
    ) as unknown as GitRegistrationEntry;

    const ctrTrapped = Object.defineProperties(
      { id: "", canonicalTarget: targetW, running: true, name: trappedValue },
      {
        projectId: {
          enumerable: true,
          get() {
            calls += 1;
            return "demo-app";
          },
        },
        toJSON: { value: bump },
      },
    ) as unknown as ContainerEntry;

    const evTrapped = Object.defineProperties(
      { path: "", checkoutId: checkoutIdW, digestVerified: trappedValue },
      {
        canonicalTarget: {
          enumerable: true,
          get() {
            calls += 1;
            return targetW;
          },
        },
        toJSON: { value: bump },
      },
    ) as unknown as EvidenceRefEntry;

    const invalidTrapped = Object.defineProperties(
      { filename: "corrupt.json" },
      {
        detail: {
          enumerable: true,
          get() {
            calls += 1;
            return "corrupt";
          },
        },
        toJSON: { value: bump },
      },
    ) as unknown as { readonly filename: string; readonly detail: string };

    return {
      getCalls: () => calls,
      recTrapped,
      regTrapped,
      ctrTrapped,
      evTrapped,
      invalidTrapped,
    };
  };

  const trappedOutputs: string[] = [];
  for (const reverse of [false, true]) {
    const t = makeTrappedInputs();
    const validReg: GitRegistrationEntry = {
      path: targetW,
      repoCommon,
      prunable: true,
      missingAtMs: 0,
    };
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: reverse ? [t.regTrapped, validReg] : [validReg, t.regTrapped],
      records: [t.recTrapped],
      invalidRecords: [t.invalidTrapped],
      containers: [t.ctrTrapped],
      evidenceRefs: [t.evTrapped],
      nowMs: 100_000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(t.getCalls(), 0, `trapped inputs reverse=${String(reverse)}`);
    assert.equal(res.ok, true);
    assert.equal(res.counts.prunableEligibleReview, 0);
    trappedOutputs.push(JSON.stringify(res));
  }
  assert.equal(trappedOutputs[0], trappedOutputs[1]);
});

void test("redesign #681: ContainerEntry rejects non-boolean running and invalid optional fields, propagates identity to Pass 4d, and excludes unknown running from stopped counts", () => {
  const targetW = "/w";
  const repoCommon = "/repo/.git";
  const checkoutIdW = computeCheckoutId(targetW, repoCommon);
  const inspectCommands = { inspectResource: "inspect" };

  // Boolean controls: true -> orphan-live-resources; false -> prunable-eligible-review (with stopped count 1).
  const runningTrue = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [],
    containers: [{ id: "ctr", projectId: "demo-app", canonicalTarget: targetW, running: true }],
    evidenceRefs: [],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(runningTrue.ok, true);
  assert.equal(runningTrue.counts.orphanLiveResources, 1);
  const runningTrueEntry = runningTrue.entries[0];
  assert.ok(runningTrueEntry !== undefined);
  assert.equal(runningTrueEntry.runningContainerCount, 1);
  assert.deepEqual(runningTrueEntry.runningContainerIds, ["ctr"]);
  assert.equal(runningTrueEntry.stoppedContainerCount, 0);
  assert.deepEqual(runningTrueEntry.stoppedContainerIds, []);

  const runningFalse = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [],
    containers: [
      {
        id: "ctr",
        name: "web",
        projectId: "demo-app",
        canonicalTarget: targetW,
        running: false,
        labels: { env: "dev", role: "app" },
      },
    ],
    evidenceRefs: [],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(runningFalse.ok, true);
  assert.equal(runningFalse.counts.prunableEligibleReview, 1);
  const runningFalseEntry = runningFalse.entries[0];
  assert.ok(runningFalseEntry !== undefined);
  assert.equal(runningFalseEntry.runningContainerCount, 0);
  assert.equal(runningFalseEntry.stoppedContainerCount, 1);
  assert.deepEqual(runningFalseEntry.stoppedContainerIds, ["ctr"]);

  // Every non-boolean running value MUST fail closed as ownership-unknown and NEVER count as stopped.
  const invalidRunningCases: readonly {
    readonly label: string;
    readonly patch: Record<string, unknown>;
  }[] = [
    { label: "omitted", patch: {} },
    { label: "undefined", patch: { running: undefined } },
    { label: "null", patch: { running: null } },
    { label: "number 1", patch: { running: 1 } },
    { label: 'string "true"', patch: { running: "true" } },
    { label: "number 0", patch: { running: 0 } },
    { label: 'string "false"', patch: { running: "false" } },
    { label: "object {}", patch: { running: {} } },
  ];

  for (const invalidCase of invalidRunningCases) {
    for (const idKey of ["canonicalTarget", "checkoutId"] as const) {
      for (const mode of ["prunable", "healthy"] as const) {
        const badContainer = {
          id: "ctr",
          projectId: "demo-app",
          ...(idKey === "canonicalTarget"
            ? { canonicalTarget: targetW }
            : { checkoutId: checkoutIdW }),
          ...invalidCase.patch,
        } as unknown as ContainerEntry;

        const res = reconcileProjectResources({
          projectId: "demo-app",
          registrations: [
            mode === "prunable"
              ? { path: targetW, repoCommon, prunable: true, missingAtMs: 0 }
              : { path: targetW, repoCommon, prunable: false },
          ],
          records: [],
          containers: [badContainer],
          evidenceRefs: [],
          nowMs: 1000,
          graceSeconds: 1,
          pathExists: () => mode === "healthy",
          commands: inspectCommands,
        });

        const ctx = `running=${invalidCase.label} key=${idKey} mode=${mode}`;
        assert.equal(res.ok, true, ctx);
        assert.equal(res.mutated, false, ctx);
        assert.equal(res.counts.prunableEligibleReview, 0, ctx);
        assert.equal(res.counts.healthy, 0, ctx);
        assert.equal(res.counts.orphanLiveResources, 0, ctx);
        assert.equal(res.counts.ownershipUnknown, 2, ctx);

        const regEntry = res.entries.find((e) => e.registrationPresent);
        const ctrEntry = res.entries.find((e) => !e.registrationPresent);
        assert.ok(regEntry !== undefined, ctx);
        assert.ok(ctrEntry !== undefined, ctx);
        assert.equal(regEntry.classification, "ownership-unknown", ctx);
        assert.equal(regEntry.reason, "resource-ownership-unknown", ctx);
        assert.equal(regEntry.containerCount, 0, ctx);
        assert.equal(regEntry.stoppedContainerCount, 0, ctx);
        assert.deepEqual(regEntry.stoppedContainerIds, [], ctx);

        assert.equal(ctrEntry.classification, "ownership-unknown", ctx);
        assert.equal(ctrEntry.reason, "resource-ownership-unknown", ctx);
        assert.equal(ctrEntry.containerCount, 1, ctx);
        assert.deepEqual(ctrEntry.containerIds, ["ctr"], ctx);
        assert.equal(ctrEntry.runningContainerCount, 0, ctx);
        assert.deepEqual(ctrEntry.runningContainerIds, [], ctx);
        assert.equal(ctrEntry.stoppedContainerCount, 0, ctx);
        assert.deepEqual(ctrEntry.stoppedContainerIds, [], ctx);
      }
    }
  }

  // Permutations of multiple non-boolean running containers produce byte-identical output and never allow review.
  const ctrMissing = {
    id: "ctr-a",
    projectId: "demo-app",
    canonicalTarget: targetW,
  } as unknown as ContainerEntry;
  const ctrString = {
    id: "ctr-b",
    projectId: "demo-app",
    checkoutId: checkoutIdW,
    running: "true",
  } as unknown as ContainerEntry;
  const permFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [],
    containers: [ctrMissing, ctrString],
    evidenceRefs: [],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  const permRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
    records: [],
    containers: [ctrString, ctrMissing],
    evidenceRefs: [],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(permFwd.ok, true);
  assert.equal(permRev.ok, true);
  assert.equal(permFwd.counts.prunableEligibleReview, 0);
  assert.equal(permFwd.counts.ownershipUnknown, 3);
  for (const e of permFwd.entries) {
    assert.equal(e.stoppedContainerCount, 0);
    assert.deepEqual(e.stoppedContainerIds, []);
  }
  assert.equal(JSON.stringify(permFwd), JSON.stringify(permRev));

  // Invalid optional fields on ContainerEntry (name, projectId, labels) are rejected and propagate identity.
  const invalidOptionalContainers: readonly {
    readonly label: string;
    readonly container: unknown;
  }[] = [
    {
      label: "non-string name",
      container: {
        id: "ctr",
        name: 123,
        projectId: "demo-app",
        canonicalTarget: targetW,
        running: true,
      },
    },
    {
      label: "null name",
      container: {
        id: "ctr",
        name: null,
        projectId: "demo-app",
        canonicalTarget: targetW,
        running: false,
      },
    },
    {
      label: "invalid projectId string",
      container: { id: "ctr", projectId: "../bad", canonicalTarget: targetW, running: true },
    },
    {
      label: "null labels",
      container: {
        id: "ctr",
        projectId: "demo-app",
        canonicalTarget: targetW,
        running: true,
        labels: null,
      },
    },
    {
      label: "array labels",
      container: {
        id: "ctr",
        projectId: "demo-app",
        canonicalTarget: targetW,
        running: true,
        labels: ["a"],
      },
    },
    {
      label: "non-string label value",
      container: {
        id: "ctr",
        projectId: "demo-app",
        checkoutId: checkoutIdW,
        running: false,
        labels: { env: 1 },
      },
    },
    {
      label: "foreign container with non-boolean running",
      container: {
        id: "ctr-foreign",
        projectId: "other-proj",
        canonicalTarget: targetW,
        running: "true",
      },
    },
  ];
  for (const item of invalidOptionalContainers) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
      records: [],
      containers: [item.container as ContainerEntry],
      evidenceRefs: [],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(res.ok, true, item.label);
    assert.equal(res.counts.prunableEligibleReview, 0, item.label);
    assert.equal(res.counts.ownershipUnknown, 2, item.label);
  }
});

void test("redesign #681: GitRegistrationEntry rejects non-boolean prunable and invalid prunableReason, propagates valid path, and treats invalid missingAtMs conservatively", () => {
  const targetW = "/w";
  const repoCommon = "/repo/.git";
  const inspectCommands = { inspectResource: "inspect" };

  const invalidPrunableValues: readonly {
    readonly label: string;
    readonly patch: Record<string, unknown>;
  }[] = [
    { label: 'string "true"', patch: { prunable: "true" } },
    { label: 'string "false"', patch: { prunable: "false" } },
    { label: "number 1", patch: { prunable: 1 } },
    { label: "number 0", patch: { prunable: 0 } },
    { label: "undefined", patch: { prunable: undefined } },
    { label: "omitted", patch: {} },
    { label: "null", patch: { prunable: null } },
  ];

  for (const bad of invalidPrunableValues) {
    const badReg = {
      path: targetW,
      repoCommon,
      ...bad.patch,
    } as unknown as GitRegistrationEntry;

    // Standalone: NEVER classified as healthy or prunable-eligible-review!
    const standalone = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [badReg],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => true,
      commands: inspectCommands,
    });
    assert.equal(standalone.ok, true, `standalone ${bad.label}`);
    assert.equal(standalone.counts.healthy, 0, `standalone ${bad.label}`);
    assert.equal(standalone.counts.prunableEligibleReview, 0, `standalone ${bad.label}`);
    assert.equal(standalone.counts.ownershipUnknown, 1, `standalone ${bad.label}`);
    assert.equal(
      standalone.entries[0]?.classification,
      "ownership-unknown",
      `standalone ${bad.label}`,
    );

    // Paired with a valid registration for the same path: Pass 4d taints it in both orders!
    const validPrunable: GitRegistrationEntry = {
      path: targetW,
      repoCommon,
      prunable: true,
      missingAtMs: 0,
    };
    const fwd = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [badReg, validPrunable],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    const rev = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [validPrunable, badReg],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(fwd.ok, true, `paired ${bad.label}`);
    assert.equal(rev.ok, true, `paired ${bad.label}`);
    assert.equal(fwd.counts.prunableEligibleReview, 0, `paired ${bad.label}`);
    assert.equal(fwd.counts.ownershipUnknown, 2, `paired ${bad.label}`);
    assert.equal(JSON.stringify(fwd), JSON.stringify(rev), `paired perm ${bad.label}`);
  }

  // Non-string prunableReason is rejected and propagates valid path into Pass 4d.
  for (const badReason of [123, null, true, {}]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [
        { path: targetW, repoCommon, prunable: true, missingAtMs: 0 },
        {
          path: targetW,
          repoCommon,
          prunable: true,
          prunableReason: badReason,
        } as unknown as GitRegistrationEntry,
      ],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(res.ok, true);
    assert.equal(res.counts.prunableEligibleReview, 0);
    assert.equal(res.counts.ownershipUnknown, 2);
  }

  // Invalid missingAtMs values are treated conservatively as undefined -> prunable-within-grace (even at graceSeconds=0).
  for (const badMissingAt of ["0", null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const regBadTs = {
      path: targetW,
      repoCommon,
      prunable: true,
      missingAtMs: badMissingAt,
    } as unknown as GitRegistrationEntry;
    const single = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [regBadTs],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 0,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(single.ok, true, String(badMissingAt));
    assert.equal(single.counts.prunableWithinGrace, 1, String(badMissingAt));
    assert.equal(single.counts.prunableEligibleReview, 0, String(badMissingAt));
    assert.equal(single.entries[0]?.missingAtMs, undefined, String(badMissingAt));

    // Duplicate registration mixing valid missingAtMs: 0 and invalid missingAtMs stays within grace in both orders.
    const regGoodTs: GitRegistrationEntry = {
      path: targetW,
      repoCommon,
      prunable: true,
      missingAtMs: 0,
    };
    const dupFwd = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [regGoodTs, regBadTs],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 0,
      pathExists: () => false,
      commands: inspectCommands,
    });
    const dupRev = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [regBadTs, regGoodTs],
      records: [],
      containers: [],
      evidenceRefs: [],
      nowMs: 100_000,
      graceSeconds: 0,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(dupFwd.ok, true, `dup ${String(badMissingAt)}`);
    assert.equal(dupRev.ok, true, `dup ${String(badMissingAt)}`);
    assert.equal(dupFwd.counts.prunableWithinGrace, 1, `dup ${String(badMissingAt)}`);
    assert.equal(dupFwd.counts.prunableEligibleReview, 0, `dup ${String(badMissingAt)}`);
    assert.equal(
      JSON.stringify(dupFwd),
      JSON.stringify(dupRev),
      `dup perm ${String(badMissingAt)}`,
    );
  }
});

void test("redesign #681: EvidenceRefEntry rejects non-boolean digestVerified and relative path and propagates valid identity to Pass 4d", () => {
  const targetW = "/w";
  const repoCommon = "/repo/.git";
  const checkoutIdW = computeCheckoutId(targetW, repoCommon);
  const inspectCommands = { inspectResource: "inspect" };

  // Controls: boolean true, false, and omitted undefined digestVerified all join cleanly as orphan-live-resources.
  for (const goodDigest of [true, false, undefined]) {
    const ev: EvidenceRefEntry = {
      path: "/ev/run.json",
      checkoutId: checkoutIdW,
      ...(goodDigest === undefined ? {} : { digestVerified: goodDigest }),
    };
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
      records: [],
      containers: [],
      evidenceRefs: [ev],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(res.ok, true, String(goodDigest));
    assert.equal(res.counts.orphanLiveResources, 1, String(goodDigest));
    assert.equal(res.counts.ownershipUnknown, 0, String(goodDigest));
  }

  // Invalid non-boolean digestVerified values MUST be rejected and taint matching groups via Pass 4d.
  const invalidDigestCases: readonly { readonly label: string; readonly value: unknown }[] = [
    { label: 'string "true"', value: "true" },
    { label: 'string "false"', value: "false" },
    { label: "number 1", value: 1 },
    { label: "number 0", value: 0 },
    { label: "null", value: null },
    { label: "object {}", value: {} },
  ];
  for (const badDigest of invalidDigestCases) {
    for (const idKey of ["checkoutId", "canonicalTarget"] as const) {
      for (const mode of ["prunable", "healthy"] as const) {
        const badEv = {
          path: "/ev/run.json",
          ...(idKey === "checkoutId" ? { checkoutId: checkoutIdW } : { canonicalTarget: targetW }),
          digestVerified: badDigest.value,
        } as unknown as EvidenceRefEntry;

        const res = reconcileProjectResources({
          projectId: "demo-app",
          registrations: [
            mode === "prunable"
              ? { path: targetW, repoCommon, prunable: true, missingAtMs: 0 }
              : { path: targetW, repoCommon, prunable: false },
          ],
          records: [],
          containers: [],
          evidenceRefs: [badEv],
          nowMs: 1000,
          graceSeconds: 1,
          pathExists: () => mode === "healthy",
          commands: inspectCommands,
        });

        const ctx = `digestVerified=${badDigest.label} key=${idKey} mode=${mode}`;
        assert.equal(res.ok, true, ctx);
        assert.equal(res.counts.prunableEligibleReview, 0, ctx);
        assert.equal(res.counts.healthy, 0, ctx);
        assert.equal(res.counts.orphanLiveResources, 0, ctx);
        assert.equal(res.counts.ownershipUnknown, 2, ctx);

        const regEntry = res.entries.find((e) => e.registrationPresent);
        const evEntry = res.entries.find((e) => !e.registrationPresent);
        assert.ok(regEntry !== undefined, ctx);
        assert.ok(evEntry !== undefined, ctx);
        assert.equal(regEntry.classification, "ownership-unknown", ctx);
        assert.equal(regEntry.evidenceCount, 0, ctx);
        assert.equal(evEntry.classification, "ownership-unknown", ctx);
        assert.equal(evEntry.evidenceCount, 1, ctx);
        assert.deepEqual(evEntry.evidencePaths, ["/ev/run.json"], ctx);
      }
    }
  }

  // Relative or traversal path on EvidenceRefEntry is rejected and propagates valid identity to Pass 4d.
  for (const badPath of ["relative/ev.json", "/ev/../escape.json"]) {
    const res = reconcileProjectResources({
      projectId: "demo-app",
      registrations: [{ path: targetW, repoCommon, prunable: true, missingAtMs: 0 }],
      records: [],
      containers: [],
      evidenceRefs: [{ path: badPath, canonicalTarget: targetW }],
      nowMs: 1000,
      graceSeconds: 1,
      pathExists: () => false,
      commands: inspectCommands,
    });
    assert.equal(res.ok, true, badPath);
    assert.equal(res.counts.prunableEligibleReview, 0, badPath);
    assert.equal(res.counts.ownershipUnknown, 2, badPath);
  }

  // Non-object elements in any input array fail closed cleanly without throwing and stay permutation-invariant.
  const nonObjFwd = reconcileProjectResources({
    projectId: "demo-app",
    registrations: [null, "bad"] as unknown as GitRegistrationEntry[],
    records: [42, []] as unknown as ResourceOwnerRecord[],
    containers: [null, 1] as unknown as ContainerEntry[],
    evidenceRefs: [false, "x"] as unknown as EvidenceRefEntry[],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  const nonObjRev = reconcileProjectResources({
    projectId: "demo-app",
    registrations: ["bad", null] as unknown as GitRegistrationEntry[],
    records: [[], 42] as unknown as ResourceOwnerRecord[],
    containers: [1, null] as unknown as ContainerEntry[],
    evidenceRefs: ["x", false] as unknown as EvidenceRefEntry[],
    nowMs: 1000,
    graceSeconds: 1,
    pathExists: () => false,
    commands: inspectCommands,
  });
  assert.equal(nonObjFwd.ok, true);
  assert.equal(nonObjRev.ok, true);
  assert.equal(nonObjFwd.counts.ownershipUnknown, 8);
  assert.equal(nonObjFwd.counts.invalidRecords, 2);
  assert.equal(JSON.stringify(nonObjFwd), JSON.stringify(nonObjRev));
});

void test("PR #682 r1 F1: graceSeconds defaults only on undefined and rejects null or non-number values", () => {
  const baseOptions = {
    projectId: "demo-app",
    registrations: [{ path: "/missing-review-682", prunable: true, missingAtMs: 0 }],
    containers: [],
    records: [],
    evidenceRefs: [],
    nowMs: 86_400_001,
    pathExists: () => false,
    commands: { inspectResource: "inspect" },
  } as const;

  // Control: omitted / undefined graceSeconds still defaults to 86400.
  const defaultGrace = reconcileProjectResources({
    ...baseOptions,
    registrations: [...baseOptions.registrations],
    containers: [],
    records: [],
    evidenceRefs: [],
  });
  assert.equal(defaultGrace.ok, true);
  assert.equal(defaultGrace.mutated, false);
  assert.equal(defaultGrace.graceSeconds, defaultReconciliationGraceSeconds);
  assert.equal(defaultGrace.counts.prunableEligibleReview, 1);

  // graceSeconds: null (and other non-number values) must fail closed with reconcile-config-invalid.
  for (const badGrace of [null, "60", true, {}]) {
    const label = JSON.stringify(badGrace);
    const res = reconcileProjectResources({
      ...baseOptions,
      registrations: [...baseOptions.registrations],
      containers: [],
      records: [],
      evidenceRefs: [],
      graceSeconds: badGrace as unknown as number,
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.reason, "reconcile-config-invalid", label);
    assert.equal(res.mutated, false, label);
    assert.equal(res.inspectCommand, "inspect", label);
    assert.ok(res.diagnostic.includes("inspect"), label);
  }
});

void test("PR #682 r1 F2: lone UTF-16 surrogates in container IDs hash distinctly and stay invariant under input reversal", () => {
  const baseOptions = {
    projectId: "demo-app",
    registrations: [{ path: "/missing-review-682", prunable: true, missingAtMs: 0 }],
    records: [],
    evidenceRefs: [],
    nowMs: 86_400_001,
    pathExists: () => false,
    commands: { inspectResource: "inspect" },
  } as const;

  const surrogateFwdContainers = JSON.parse(
    '[{"id":"\\ud800","running":false},{"id":"\\ud801","running":false}]',
  ) as ContainerEntry[];
  const surrogateRevContainers = [...surrogateFwdContainers].reverse();
  const surrogateFwd = reconcileProjectResources({
    ...baseOptions,
    registrations: [...baseOptions.registrations],
    containers: surrogateFwdContainers,
    records: [],
    evidenceRefs: [],
  });
  const surrogateRev = reconcileProjectResources({
    ...baseOptions,
    registrations: [...baseOptions.registrations],
    containers: surrogateRevContainers,
    records: [],
    evidenceRefs: [],
  });
  assert.equal(surrogateFwd.ok, true);
  assert.equal(surrogateRev.ok, true);
  assert.equal(surrogateFwd.mutated, false);
  assert.deepEqual(surrogateFwd, surrogateRev);
  assert.equal(JSON.stringify(surrogateFwd), JSON.stringify(surrogateRev));
  const surrogateKeys = surrogateFwd.entries
    .filter((e) => e.classification === "ownership-unknown")
    .map((e) => e.key);
  assert.equal(surrogateKeys.length, 2);
  assert.equal(new Set(surrogateKeys).size, 2);
  assert.equal(
    surrogateKeys.some((k) => k.includes("#")),
    false,
  );

  // Also ensure lone surrogates, U+FFFD, and literal escaped sequences never collide.
  const distinctContainers = JSON.parse(
    '[{"id":"\\ud800","running":false},{"id":"\\ud801","running":false},{"id":"\\ufffd","running":false},{"id":"\\\\ud800","running":false}]',
  ) as ContainerEntry[];
  const distinctFwd = reconcileProjectResources({
    ...baseOptions,
    registrations: [],
    containers: distinctContainers,
    records: [],
    evidenceRefs: [],
  });
  const distinctRev = reconcileProjectResources({
    ...baseOptions,
    registrations: [],
    containers: [...distinctContainers].reverse(),
    records: [],
    evidenceRefs: [],
  });
  assert.equal(distinctFwd.ok, true);
  assert.equal(distinctRev.ok, true);
  assert.deepEqual(distinctFwd, distinctRev);
  const distinctKeys = distinctFwd.entries.map((e) => e.key);
  assert.equal(new Set(distinctKeys).size, 4);
  assert.equal(
    distinctKeys.some((k) => k.includes("#")),
    false,
  );
});

void test("PR #682 r1 F3: commands.inspectResource must remain non-empty after sanitizeDiagnostic", () => {
  const baseOptions = {
    projectId: "demo-app",
    registrations: [{ path: "/missing-review-682", prunable: true, missingAtMs: 0 }],
    containers: [],
    records: [],
    evidenceRefs: [],
    nowMs: 86_400_001,
    pathExists: () => false,
  } as const;

  for (const badCmd of ["   ", "\u00a0\u2000", "", "inspect\nnext"]) {
    const res = reconcileProjectResources({
      ...baseOptions,
      registrations: [...baseOptions.registrations],
      containers: [],
      records: [],
      evidenceRefs: [],
      commands: { inspectResource: badCmd },
    });
    assert.equal(res.ok, false, JSON.stringify(badCmd));
    assert.equal(res.reason, "reconcile-config-invalid", JSON.stringify(badCmd));
    assert.equal(res.mutated, false, JSON.stringify(badCmd));
    assert.equal(res.inspectCommand, "swarmready help worktree", JSON.stringify(badCmd));
    assert.ok(res.diagnostic.includes("swarmready help worktree"), JSON.stringify(badCmd));
    assert.equal(res.diagnostic.endsWith("inspect with:"), false, JSON.stringify(badCmd));
  }

  // Earlier config failure with whitespace-only inspectResource must also fall back to the help command.
  const badProjWithSpaces = reconcileProjectResources({
    ...baseOptions,
    projectId: "",
    registrations: [],
    containers: [],
    records: [],
    evidenceRefs: [],
    commands: { inspectResource: "   " },
  });
  assert.equal(badProjWithSpaces.ok, false);
  assert.equal(badProjWithSpaces.reason, "reconcile-config-invalid");
  assert.equal(badProjWithSpaces.mutated, false);
  assert.equal(badProjWithSpaces.inspectCommand, "swarmready help worktree");
  assert.ok(badProjWithSpaces.diagnostic.includes("swarmready help worktree"));
});
