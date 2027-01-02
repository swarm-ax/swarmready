import assert from "node:assert/strict";
import { test } from "node:test";

import { exitStatus } from "../shared/output.ts";
import { actionRequired, contract, reasonExit, rowsError } from "./contract.ts";
import { gates } from "./gates.generated.ts";

const data = contract();
const all = [...data.reasons, ...data.retire.reasons];

void test("the contract keeps its version 1 shape", () => {
  assert.equal(data.version, 1);
  assert.deepEqual(data.capabilities, ["inventory", "retire"]);
  assert.equal(data.invalidUtf8, "bytes:<hex>");
  assert.deepEqual(data.ownership, {
    schema: 1,
    unclaimed: ["clear", "unknown"],
    closedRoot: true,
    checkoutPin: true,
  });
  assert.equal(data.retire.enabled, true);
  assert.deepEqual(data.reasons, [...data.reasons].sort());
  assert.deepEqual(data.retire.reasons, [...data.retire.reasons].sort());
});

void test("every reason has exactly one exit code", () => {
  assert.equal(new Set(all).size, all.length, "A reason is listed twice.");
  assert.deepEqual(Object.keys(data.exit.byReason), [...all].sort());
  for (const reason of all) {
    assert.ok([0, 1].includes(data.exit.byReason[reason] ?? -1), reason);
    assert.equal(reasonExit(reason), data.exit.byReason[reason], reason);
  }
  assert.equal(reasonExit("no-such-reason"), 1);
});

void test("F35a: any Keep after a mutation exits 1", () => {
  assert.equal(data.exit.afterMutation, 1);
  assert.deepEqual(data.exit.success, ["already-retired", "retired"]);
  for (const reason of all)
    assert.equal(reasonExit(reason, true), data.exit.success.includes(reason) ? 0 : 1, reason);
  // A completed retirement mutated by definition and still exits 0.
  for (const reason of ["retired", "already-retired"]) {
    assert.equal(reasonExit(reason, true), 0, reason);
    assert.equal(rowsError([{ reason, next: "L", mutated: true }]), null);
  }
  for (const reason of ["checkout-changed", "mount-changed", "tree-changed", "tracked-edits"]) {
    assert.equal(reasonExit(reason), 0, reason);
    assert.equal(reasonExit(reason, true), 1, reason);
    assert.equal(rowsError([{ reason, next: "R" }]), null);
    assert.equal(rowsError([{ reason, next: "R", mutated: true }])?.code, actionRequired);
  }
});

void test("F35b: flag errors keep exit 2 and are not reasons", () => {
  assert.equal(data.exit.errors.WORKTREE_USAGE, 2);
  assert.equal(data.exit.errors.WORKTREE_CONFIG, 2);
  assert.ok(!all.includes("invalid-request"));
  for (const [code, status] of Object.entries(data.exit.errors))
    assert.equal(exitStatus(code), status, code);
});

void test("F35c: the result takes the maximum row exit under one error code", () => {
  assert.equal(data.exit.aggregate, "max");
  assert.equal(data.exit.errorCode, actionRequired);
  assert.equal(exitStatus(actionRequired), 1);
  assert.equal(
    rowsError([
      { reason: "retired", next: "L" },
      { reason: "open-pr", next: "R" },
    ]),
    null,
  );
  const error = rowsError([
    { reason: "retired", next: "L" },
    { reason: "remove-failed", next: "H1", message: "Git exited 255." },
    { reason: "recovery-required", next: "H2" },
  ]);
  assert.ok(error !== null);
  assert.equal(error.code, actionRequired);
  assert.equal(error.nextAction, "H1");
  assert.equal(error.message, "Action required: remove-failed and 1 more. Git exited 255.");
});

void test("F35d: inventory exits 1 when it lists recovery-required", () => {
  assert.ok(data.reasons.includes("recovery-required"));
  assert.equal(data.exit.byReason["recovery-required"], 1);
  assert.ok(data.reasons.includes("retirement-in-progress"));
  assert.equal(data.exit.byReason["retirement-in-progress"], 0);
  assert.ok(!data.retire.reasons.includes("retirement-in-progress"));
  const rows = [
    { reason: "primary-checkout", next: "L" },
    { reason: "recovery-required", next: "H" },
  ];
  assert.equal(rowsError(rows)?.nextAction, "H");
  assert.equal(
    rowsError([
      { reason: "primary-checkout", next: "L" },
      { reason: "retirement-in-progress", next: "R" },
    ]),
    null,
  );
  // Every other inventory reason is a gate Keep and exits 0.
  for (const reason of data.reasons)
    assert.equal(reasonExit(reason), reason === "recovery-required" ? 1 : 0, reason);
});

void test("F35e: gate, retire and warning codes stay apart", () => {
  const gateReasons = gates.flatMap((gate) => gate.reasons);
  for (const reason of [...gateReasons, "inspection-incomplete"])
    assert.ok(data.reasons.includes(reason), reason);
  for (const reason of ["unremovable-entry", "inspection-timeout"]) {
    assert.ok(data.reasons.includes(reason), reason);
    assert.ok(!data.retire.reasons.includes(reason), reason);
  }
  for (const reason of ["retired", "already-retired", "remove-failed", "platform-unsupported"])
    assert.ok(data.retire.reasons.includes(reason), reason);
  for (const reason of data.retire.reasons) assert.ok(!data.reasons.includes(reason), reason);
  assert.deepEqual(data.warnings, ["advisory-unavailable"]);
  assert.ok(!all.includes("advisory-unavailable"));
  assert.ok(!("advisory-unavailable" in data.exit.byReason));
});

void test("environment and post-mutation reasons exit 1", () => {
  for (const reason of [
    "runtime-unsupported",
    "platform-unsupported",
    "retire-unavailable",
    "discovery-failed",
    "admission-unavailable",
    "release-failed",
    "remove-failed",
    "record-failed",
    "recovery-required",
    "discard-recovery-required",
  ])
    assert.equal(reasonExit(reason), 1, reason);
  for (const reason of ["retired", "already-retired", "registration-missing", "batch-halted"])
    assert.equal(reasonExit(reason), 0, reason);
});

void test("setup and resource contract reasons and exits are listed explicitly", () => {
  assert.ok(data.setup.reasons.includes("setup-target-tmp"));
  assert.equal(reasonExit("setup-target-tmp"), 1);
  assert.deepEqual(data.setup.reasons, [...data.setup.reasons].sort());

  const expectedResourceReasons = [
    "admission-timeout",
    "cache-path-invalid",
    "invalid-identity",
    "profile-change-deferred",
    "profile-command-failed",
    "profile-incomplete",
    "registry-invalid",
    "resource-orphan",
    "slot-exhausted",
    "slot-unavailable",
    "target-is-primary",
  ];
  assert.deepEqual(data.resource.reasons, expectedResourceReasons);
  assert.equal(data.resource.reasons.includes("profile-not-configured"), false);
  assert.equal("profile-not-configured" in data.resource.exit, false);
  for (const reason of expectedResourceReasons) {
    assert.equal(data.resource.exit[reason], 1, reason);
    // retire pre-mutation admission-timeout keeps exit 0 in reasonExit().
    assert.equal(reasonExit(reason), reason === "admission-timeout" ? 0 : 1, reason);
  }
  assert.deepEqual(data.resource.configReasons, ["profile-not-configured", "setup-config-invalid"]);
  assert.deepEqual(data.resource.configError, {
    reason: "setup-config-invalid",
    code: "WORKTREE_CONFIG",
    exit: 2,
  });
  assert.equal(data.exit.errors[data.resource.configError.code], 2);
});

void test("recover always requires action without changing inventory or retire exits", () => {
  assert.deepEqual(data.recover.reasons, Object.keys(data.recover.exit).sort());
  for (const reason of data.recover.reasons) assert.equal(data.recover.exit[reason], 1);
  for (const reason of [
    "admission-timeout",
    "admission-lost",
    "release-plan-invalid",
    "unsafe-record-entry",
    "resource-ownership-unknown",
  ]) {
    assert.equal(data.recover.exit[reason], 1);
    assert.equal(reasonExit(reason), 0);
  }
  for (const reason of ["user-retirement-disabled", "unknown-retirement-preference"]) {
    assert.ok(data.recover.reasons.includes(reason), reason);
    assert.equal(data.recover.exit[reason], 1, reason);
    assert.equal(reasonExit(reason), 0, reason);
  }
  assert.equal(data.recover.exit["recovery-required"], 1);
  assert.equal(data.exit.byReason["recovery-required"], 1);
});
