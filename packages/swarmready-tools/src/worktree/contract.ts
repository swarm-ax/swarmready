import { ToolError } from "../shared/output.ts";
import { gates } from "./gates.generated.ts";

// Gate reasons declared before their gate module lands. Inventory and retire
// share every gate, so these exit 0 like every other gate Keep.
const declaredGateReasons = ["inspection-timeout"];

// Reasons only retire reports. Inventory and retire both report every reason
// in contract().reasons. The value is the exit code before any mutation.
const retireExits: Readonly<Record<string, 0 | 1>> = {
  retired: 0,
  "already-retired": 0,
  eligible: 0,
  "user-retirement-disabled": 0,
  "unknown-retirement-preference": 0,
  "automatic-retirement-opt-out": 0,
  "registration-missing": 0,
  "checkout-changed": 0,
  "admission-timeout": 0,
  "admission-lost": 0,
  "unsafe-record-entry": 0,
  "release-plan-invalid": 0,
  "resource-ownership-unknown": 0,
  "discard-rejected": 0,
  "mount-changed": 0,
  "tree-changed": 0,
  "batch-halted": 0,
  "release-failed": 1,
  "remove-failed": 1,
  "record-failed": 1,
  "discard-recovery-required": 1,
  "runtime-unsupported": 1,
  "platform-unsupported": 1,
  "discovery-failed": 1,
  "admission-unavailable": 1,
  "retire-unavailable": 1,
};

// The reasons that report a completed retirement rather than a Keep.
const successReasons: readonly string[] = ["already-retired", "retired"];

// Inventory lists an unresolved removal with recovery-required (exit 1) and
// an active admission-held retirement with retirement-in-progress (exit 0, F24).
const sharedExits: Readonly<Record<string, 0 | 1>> = {
  "recovery-required": 1,
  "retirement-in-progress": 0,
};

// Setup failure reasons that exit 1. setup-config-invalid is a configuration
// error (exit 2, WORKTREE_CONFIG) rather than a 0/1 row reason.
export const setupExits: Readonly<Record<string, 1>> = {
  "setup-incomplete": 1,
  "setup-source-missing": 1,
  "setup-symlink-escape": 1,
  "setup-copy-failed": 1,
  "setup-install-failed": 1,
  "setup-target-invalid": 1,
  "setup-target-is-primary": 1,
  "setup-target-tmp": 1,
  "setup-source-invalid": 1,
  "setup-exclusion-violation": 1,
};

// Resource failure reasons that exit 1. Listed explicitly on contract().resource
// so admission-timeout keeps its retire pre-mutation exit 0 in reasonExit().
// setup-config-invalid and profile-not-configured are configuration errors
// (exit 2, WORKTREE_CONFIG) rather than 0/1 row reasons.
export const resourceExits: Readonly<Record<string, 1>> = {
  "admission-timeout": 1,
  "profile-change-deferred": 1,
  "profile-command-failed": 1,
  "slot-exhausted": 1,
  "slot-unavailable": 1,
  "resource-orphan": 1,
  "registry-invalid": 1,
  "invalid-identity": 1,
  "cache-path-invalid": 1,
  "target-is-primary": 1,
  "profile-incomplete": 1,
};

// A recovered resource still leaves a checkout requiring operator action.
const recoverExits = {
  "user-retirement-disabled": 1,
  "unknown-retirement-preference": 1,
  "recovery-required": 1,
  "admission-timeout": 1,
  "admission-lost": 1,
  "unsafe-record-entry": 1,
  "release-plan-invalid": 1,
  "resource-ownership-unknown": 1,
  "record-failed": 1,
  "release-failed": 1,
} as const;
export type RecoverReason = keyof typeof recoverExits;

export const setupConfigReason = "setup-config-invalid" as const;
export const resourceConfigReasons: readonly string[] = [
  "profile-not-configured",
  "setup-config-invalid",
];

// A row that needs operator action makes the whole result exit 1 with this
// error code. exitStatus() maps it to 1 because it ends in neither USAGE nor CONFIG.
export const actionRequired = "WORKTREE_ACTION_REQUIRED";

// Every worktree error code and its exit status. Flag and grammar errors,
// including invalid flag combinations, stay WORKTREE_USAGE with exit 2.
const errorExits: Readonly<Record<string, 1 | 2>> = {
  [actionRequired]: 1,
  COMMAND_FAILED: 1,
  UNSUPPORTED_PLATFORM: 1,
  WORKTREE_CONFIG: 2,
  WORKTREE_DISCOVERY: 1,
  WORKTREE_GATE_INDEX: 1,
  WORKTREE_USAGE: 2,
};

function gateReasons(): string[] {
  return ["inspection-incomplete", ...declaredGateReasons, ...gates.flatMap((g) => g.reasons)];
}

export interface Contract {
  version: 1;
  capabilities: string[];
  reasons: string[];
  ownership: { schema: 1; unclaimed: string[]; closedRoot: true; checkoutPin: true };
  invalidUtf8: string;
  warnings: string[];
  retire: { enabled: boolean; reasons: string[] };
  recover: { reasons: string[]; exit: Record<string, 1> };
  setup: {
    reasons: string[];
    configError: { reason: "setup-config-invalid"; code: "WORKTREE_CONFIG"; exit: 2 };
  };
  resource: {
    reasons: string[];
    exit: Record<string, 1>;
    configReasons: string[];
    configError: { reason: "setup-config-invalid"; code: "WORKTREE_CONFIG"; exit: 2 };
  };
  exit: {
    byReason: Record<string, 0 | 1>;
    afterMutation: 1;
    success: readonly string[];
    aggregate: "max";
    errorCode: string;
    errors: Readonly<Record<string, 1 | 2>>;
  };
}

export function contract(): Contract {
  const reasons = [...gateReasons(), ...Object.keys(sharedExits)].sort();
  const retire = Object.keys(retireExits).sort();
  const byReason: Record<string, 0 | 1> = {};
  for (const reason of [...reasons, ...retire].sort()) byReason[reason] = reasonExit(reason);
  const resourceReasons = Object.keys(resourceExits).sort();
  const resourceExit: Record<string, 1> = {};
  for (const reason of resourceReasons) resourceExit[reason] = 1;
  return {
    version: 1,
    capabilities: ["inventory", "retire"],
    reasons,
    ownership: { schema: 1, unclaimed: ["clear", "unknown"], closedRoot: true, checkoutPin: true },
    invalidUtf8: "bytes:<hex>",
    // Warnings never change a verdict or the exit code.
    warnings: ["advisory-unavailable"],
    retire: { enabled: true, reasons: retire },
    recover: { reasons: Object.keys(recoverExits).sort(), exit: { ...recoverExits } },
    setup: {
      reasons: Object.keys(setupExits).sort(),
      configError: { reason: setupConfigReason, code: "WORKTREE_CONFIG", exit: 2 },
    },
    resource: {
      reasons: resourceReasons,
      exit: resourceExit,
      configReasons: [...resourceConfigReasons].sort(),
      configError: { reason: setupConfigReason, code: "WORKTREE_CONFIG", exit: 2 },
    },
    exit: {
      byReason,
      afterMutation: 1,
      success: successReasons,
      aggregate: "max",
      errorCode: actionRequired,
      errors: errorExits,
    },
  };
}

// Exit code of one row. Any Keep after the candidate's first mutation
// (resource release, evidence discard or removal) exits 1: the checkout may
// no longer be in its inspected state. A completed retirement is not a Keep
// and exits 0 although it mutated. An unknown reason exits 1.
export function reasonExit(reason: string, mutated = false): 0 | 1 {
  if (mutated && !successReasons.includes(reason)) return 1;
  if (Object.hasOwn(sharedExits, reason)) return sharedExits[reason] ?? 1;
  if (Object.hasOwn(retireExits, reason)) return retireExits[reason] ?? 1;
  if (Object.hasOwn(setupExits, reason)) return 1;
  if (Object.hasOwn(resourceExits, reason)) return 1;
  return gateReasons().includes(reason) ? 0 : 1;
}

export interface ExitRow {
  readonly reason: string;
  readonly next: string;
  readonly message?: string;
  readonly mutated?: boolean;
}

// The result exits with the maximum row exit. When that is 1, the error
// names the first such row and its next command.
export function rowsError(rows: readonly ExitRow[]): ToolError | null {
  const failing = rows.filter((row) => reasonExit(row.reason, row.mutated) === 1);
  const first = failing[0];
  if (first === undefined) return null;
  const more = failing.length > 1 ? " and " + String(failing.length - 1) + " more" : "";
  return new ToolError(
    actionRequired,
    "Action required: " +
      first.reason +
      more +
      "." +
      (first.message === undefined || first.message === "" ? "" : " " + first.message),
    first.next,
  );
}
