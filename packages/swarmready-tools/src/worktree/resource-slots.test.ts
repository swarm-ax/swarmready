import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";

import type { AdmissionHold, AdmissionKey, AdmissionLockProvider } from "./platform.ts";
import {
  isLoopbackPortAvailable,
  portsForSlot,
  preferredSlot,
  selectExplicitSlot,
  selectFreeSlot,
  withResourcePoolLock,
  type ResourcePoolLockProvider,
} from "./resource-slots.ts";

const sampleCommands = {
  allocateRetry: "swarmready worktree resource ensure --config project.json",
  inspectResource: "swarmready worktree resource inspect --config project.json",
};

const sampleProfile = {
  projectId: "demo-app",
  slotCount: 5,
  ports: [
    { name: "api", base: 4000 },
    { name: "web", base: 5000 },
  ],
  sharedReservedSlots: [0],
};

void test("preferredSlot is deterministic and bounded by slotCount", () => {
  const first = preferredSlot("demo-app", "/work/trees/wt-a", 800);
  const second = preferredSlot("demo-app", "/work/trees/wt-a/", 800);
  assert.equal(first, second);
  assert.ok(Number.isSafeInteger(first) && first >= 0 && first < 800);
  assert.throws(() => preferredSlot("", "/work/trees/wt-a", 10));
  assert.throws(() => preferredSlot("demo-app", "/work/trees/wt-a", 0));
  assert.throws(() => preferredSlot("demo-app", "relative/wt-a", 10));
  assert.throws(() => preferredSlot("demo-app", "/work/trees/../wt-a", 10));
});

void test("portsForSlot computes base + slot and validates port bounds", () => {
  const ports = portsForSlot(sampleProfile.ports, 3);
  assert.deepEqual(ports, { api: 4003, web: 5003 });
  assert.throws(() => portsForSlot(sampleProfile.ports, -1));
  assert.throws(() => portsForSlot([{ name: "high", base: 65535 }], 1));
  assert.throws(() => portsForSlot([{ name: "zero", base: 0 }], 1));
  assert.throws(() => portsForSlot([{ name: "neg", base: -5 }], 10));
  assert.throws(() => portsForSlot([{ name: "", base: 4000 }], 1));
  assert.throws(() => portsForSlot([{ name: "a".repeat(129), base: 4000 }], 1));
  assert.throws(() =>
    portsForSlot(
      [
        { name: "a", base: 4000 },
        { name: "b", base: 4000 },
      ],
      1,
    ),
  );
});

void test("selectFreeSlot wraps around reserved, leased, orphan, and busy/throwing ports (WL-resource-slots)", async () => {
  const receivedArgs: [string, string, number][] = [];
  const probedPorts: number[] = [];

  const result = await selectFreeSlot({
    profile: sampleProfile,
    canonicalTarget: "/work/trees/wt-wrap",
    existingRecords: [
      { slot: 4, status: "active" },
      { slot: 1, status: "orphan" },
    ],
    preferredSlotFn: (projectId, canonicalPath, slotCount) => {
      receivedArgs.push([projectId, canonicalPath, slotCount]);
      // Start at last slot to force wraparound: 4 (leased) -> 0 (reserved) -> 1 (orphan) -> 2 (busy port) -> 3 (free).
      return slotCount - 1;
    },
    isPortAvailable: (port) => {
      probedPorts.push(port);
      if (port === 4002) return false;
      if (port === 5002) throw new Error("unexpected probe error");
      return true;
    },
    commands: sampleCommands,
  });

  assert.deepEqual(receivedArgs, [["demo-app", "/work/trees/wt-wrap", 5]]);
  assert.equal(result.ok, true);
  assert.equal(result.slot, 3);
  assert.deepEqual(result.ports, { api: 4003, web: 5003 });
  assert.deepEqual(probedPorts, [4002, 4003, 5003]);
});

void test("selectFreeSlot treats throwing port probe as unavailable (fail closed) and reports exhaustion", async () => {
  const result = await selectFreeSlot({
    profile: { ...sampleProfile, slotCount: 3, sharedReservedSlots: [0] },
    canonicalTarget: "/work/trees/wt-full",
    existingRecords: [{ slot: 1, status: "preserved-by-policy" }],
    preferredSlotFn: () => 0,
    isPortAvailable: () => {
      throw new Error("socket failure");
    },
    commands: sampleCommands,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "slot-exhausted");
  assert.equal(result.retryCommand, sampleCommands.allocateRetry);
  assert.ok(result.diagnostic.includes(sampleCommands.allocateRetry));
});

void test("selectExplicitSlot allocates free slot and fails in one attempt with no fallback (WL-resource-explicit-slot)", async () => {
  let probeCalls = 0;
  const free = await selectExplicitSlot({
    profile: sampleProfile,
    requestedSlot: 2,
    existingRecords: [{ slot: 3, status: "active" }],
    isPortAvailable: () => {
      probeCalls++;
      return true;
    },
    commands: sampleCommands,
  });
  assert.equal(free.ok, true);
  assert.equal(free.slot, 2);
  assert.deepEqual(free.ports, { api: 4002, web: 5002 });
  assert.equal(probeCalls, 2);

  // Out of range
  const outOfRange = await selectExplicitSlot({
    profile: sampleProfile,
    requestedSlot: 5,
    existingRecords: [],
    isPortAvailable: () => {
      throw new Error("must not probe out-of-range slot");
    },
    commands: sampleCommands,
  });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.conflictKind, "out-of-range");
  assert.equal(outOfRange.inspectCommand, sampleCommands.inspectResource);
  assert.ok(outOfRange.diagnostic.includes(sampleCommands.inspectResource));

  // Shared reserved
  const reserved = await selectExplicitSlot({
    profile: sampleProfile,
    requestedSlot: 0,
    existingRecords: [],
    isPortAvailable: () => {
      throw new Error("must not probe reserved slot");
    },
    commands: sampleCommands,
  });
  assert.equal(reserved.ok, false);
  assert.equal(reserved.conflictKind, "reserved");
  assert.equal(reserved.inspectCommand, sampleCommands.inspectResource);

  // Leased (including orphan record)
  const leased = await selectExplicitSlot({
    profile: sampleProfile,
    requestedSlot: 3,
    existingRecords: [{ slot: 3, status: "orphan" }],
    isPortAvailable: () => {
      throw new Error("must not probe leased slot");
    },
    commands: sampleCommands,
  });
  assert.equal(leased.ok, false);
  assert.equal(leased.conflictKind, "leased");
  assert.equal(leased.inspectCommand, sampleCommands.inspectResource);

  // Port in use (no fallback to slot 4 even though slot 4 is free)
  const probed: number[] = [];
  const busy = await selectExplicitSlot({
    profile: sampleProfile,
    requestedSlot: 2,
    existingRecords: [],
    isPortAvailable: (port) => {
      probed.push(port);
      return port !== 5002;
    },
    commands: sampleCommands,
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.conflictKind, "port-in-use");
  assert.equal(busy.inspectCommand, sampleCommands.inspectResource);
  assert.ok(busy.diagnostic.includes(sampleCommands.inspectResource));
  assert.deepEqual(probed, [4002, 5002]);

  // Negative zero is normalized to +0.
  const negZero = await selectExplicitSlot({
    profile: { ...sampleProfile, sharedReservedSlots: [] },
    requestedSlot: -0,
    existingRecords: [],
    isPortAvailable: () => true,
    commands: sampleCommands,
  });
  assert.equal(negZero.ok, true);
  assert.equal(Object.is(negZero.slot, 0), true);
});

void test("withResourcePoolLock uses rank-2 key, releases hold on error, and maps timeout", async () => {
  const capturedKeys: AdmissionKey[] = [];
  let released = 0;

  const mockProvider: ResourcePoolLockProvider = {
    lockDir: "/state/locks",
    verifyDirectory: () => Promise.resolve(true),
    acquire: (keys: readonly AdmissionKey[]) => {
      capturedKeys.push(...keys);
      return Promise.resolve({ keys });
    },
    verifyHeld: () => Promise.resolve(true),
    mutatorFds: () => [],
    release: (_hold: AdmissionHold) => {
      released++;
      return Promise.resolve();
    },
    gc: () => Promise.resolve(),
  };

  const ok = await withResourcePoolLock(
    { poolId: "demo-app", provider: mockProvider, commands: sampleCommands },
    () => 42,
  );
  assert.deepEqual(ok, { ok: true, value: 42 });
  assert.equal(capturedKeys.length, 1);
  assert.equal(capturedKeys[0]?.rank, 2);
  assert.equal(released, 1);

  // Hold is still released when callback throws.
  await assert.rejects(
    withResourcePoolLock(
      { poolId: "demo-app", provider: mockProvider, commands: sampleCommands },
      () => {
        throw new Error("boom");
      },
    ),
    /boom/u,
  );
  assert.equal(released, 2);

  // Timeout returns admission-timeout with retry command.
  const busyProvider: AdmissionLockProvider & { readonly lockDir: string } = {
    lockDir: "/state/locks",
    verifyDirectory: () => Promise.resolve(true),
    acquire: () => Promise.resolve(undefined),
    verifyHeld: () => Promise.resolve(false),
    mutatorFds: () => [],
    release: () => Promise.resolve(),
    gc: () => Promise.resolve(),
  };
  let now = 1000;
  const timedOut = await withResourcePoolLock(
    {
      poolId: "demo-app",
      provider: busyProvider,
      admitBudgetMs: 100,
      monotonic: () => now++,
      commands: sampleCommands,
    },
    () => "never",
  );
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "admission-timeout");
  assert.equal(timedOut.retryCommand, sampleCommands.allocateRetry);
  assert.ok(timedOut.diagnostic.includes(sampleCommands.allocateRetry));
});

void test("isLoopbackPortAvailable detects occupied and freed ephemeral loopback port", async (t) => {
  assert.equal(await isLoopbackPortAvailable(0), false);
  assert.equal(await isLoopbackPortAvailable(70000), false);

  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve());
  });
  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(closeServer);

  const addr = server.address() as AddressInfo;
  assert.equal(await isLoopbackPortAvailable(addr.port, { host: "127.0.0.1" }), false);

  await closeServer();
  assert.equal(await isLoopbackPortAvailable(addr.port, { host: "127.0.0.1" }), true);
});
