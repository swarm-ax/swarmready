export type CriterionCategory = "agents" | "architecture" | "quality" | "way-of-working";

export type BuiltinCriterion = {
  readonly id: string;
  readonly order: number;
  readonly category: CriterionCategory;
  readonly title: string;
  readonly statement: string;
};

type CriterionFields = Omit<BuiltinCriterion, "id">;

export type CriterionChange =
  | ({ readonly id: string; readonly action: "add"; readonly order?: number } & Omit<
      CriterionFields,
      "order"
    >)
  | ({
      readonly id: string;
      readonly action: "override";
      readonly reason: string;
    } & Partial<CriterionFields>)
  | { readonly id: string; readonly action: "disable"; readonly reason: string };

export type ConfigFragment = { readonly schemaVersion: 1 } & CriterionChange;

export type ConfigLayer = {
  readonly schemaVersion: 1;
  readonly designPaths?: readonly string[];
  readonly hookPaths?: readonly string[];
  readonly minReasonLength?: number;
  readonly criteria?: readonly CriterionChange[];
} & (
  | { readonly extendsBuiltin?: true }
  | { readonly extendsBuiltin: false; readonly extendsBuiltinReason: string }
);

export type MatrixStatus = "met" | "gap" | "na";

export type MatrixRow = {
  readonly id: string;
  readonly status: MatrixStatus;
  readonly detail: string;
  readonly line: number;
};

export type CheckDiagnostic = {
  readonly line: number;
  readonly message: string;
  readonly action: string;
};

export type CheckResult = {
  readonly ok: boolean;
  readonly file: string;
  readonly counts: Readonly<Record<MatrixStatus, number>>;
  readonly gaps: readonly MatrixRow[];
  readonly diagnostics: readonly CheckDiagnostic[];
};
