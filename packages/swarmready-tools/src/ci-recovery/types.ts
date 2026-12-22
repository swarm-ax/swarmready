// Public types of @swarm-ax/swarmready-tools/ci-recovery. build.ts copies this
// file into dist/ci-recovery/index.d.ts, so keep it free of imports.
export type FailureClass =
  | "infrastructure"
  | "environment"
  | "intermittent-test"
  | "functional-defect";

export interface FailureSignature {
  readonly id: string;
  readonly classification: FailureClass;
  readonly pattern: RegExp;
}

export interface FailureSample {
  readonly complete: boolean;
  readonly logs: readonly (string | null)[];
  readonly jobSteps?: readonly (readonly (JobStep | null)[])[];
}

export interface JobStep {
  readonly name: string;
  readonly number: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

export interface FailureResult {
  readonly classification: FailureClass;
  readonly complete: boolean;
  readonly signatures: readonly string[];
  readonly testIds: readonly string[];
  readonly summary: string;
}
