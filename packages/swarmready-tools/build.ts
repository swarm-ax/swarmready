import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

import { stripPackageManifest } from "../../tools/package-assets.ts";

if (process.argv.includes("--clean")) {
  for (const path of ["dist", ".pack"]) await rm(path, { recursive: true, force: true });
} else {
  const manifest = JSON.parse(await readFile("package.json", "utf8")) as Record<string, unknown>;
  const types = await readFile("src/evidence/types.ts", "utf8");
  await writeFile(
    "dist/evidence/index.d.ts",
    types +
      "\nexport declare function createEvidenceStore(config?: StoreConfig): EvidenceStore;\n" +
      "export declare function isolateEvidenceEnv(options?: IsolateEvidenceEnvOptions): IsolatedEvidenceEnv;\n" +
      "export declare function loadEvidenceConfig(options?: StoreConfig): StoreConfig;\n" +
      "export declare function runEvidenceCli(argv: readonly string[], options?: EvidenceCliOptions): Promise<EvidenceCliResult>;\n",
  );
  const recovery = await readFile("src/ci-recovery/types.ts", "utf8");
  await writeFile(
    "dist/ci-recovery/index.d.ts",
    recovery +
      "\nexport declare function classifyFailure(sample: FailureSample, extraSignatures?: readonly FailureSignature[]): FailureResult;\n" +
      "export declare function parseSignatures(input: unknown): FailureSignature[];\n" +
      "export declare function parseFlakyRecoveryArtifact(input: unknown): FlakyRecoveryArtifactResult;\n" +
      "export declare const DEFAULT_CONTENTION_THRESHOLDS: ContentionThresholds;\n" +
      "export declare function classifyTimeouts(input: TimeoutClassificationInput): TimeoutClassificationResult;\n" +
      "export declare function createContentionSampler(options?: ContentionSamplerOptions): ContentionSampler;\n" +
      "export declare function sampleContentionWindow(samples: readonly ContentionSample[], startedAt: number, finishedAt: number): ContentionWindow;\n",
  );
  const designCriteria = await readFile("src/design-criteria/types.ts", "utf8");
  await writeFile(
    "dist/design-criteria/index.d.ts",
    designCriteria +
      `
export interface DesignCriteriaOptions {
  repoDir?: string;
  config?: string;
  noUserConfig?: boolean;
  noRepoConfig?: boolean;
  builtinOnly?: boolean;
  environment?: Record<string, string | undefined>;
}

type CheckConfig = {
  criteria: readonly BuiltinCriterion[];
  disabled: readonly { id: string; source: string }[];
  minReasonLength: number;
};

export interface DesignCriteriaConfig extends CheckConfig {
  repoRoot: string | undefined;
  disabled: readonly { id: string; reason: string; source: string }[];
  designPaths: readonly string[];
  hookPaths: readonly string[];
}

export interface DesignCriteriaCliResult {
  data: unknown;
  human: string | null;
  error: (Error & { readonly code: string; readonly nextAction: string }) | null;
  warnings: { code: string; message: string }[];
  silent: boolean;
  stderr: readonly string[];
  exitCode: 0 | 1 | 2 | undefined;
  rawHumanError: boolean;
}

export declare function loadDesignCriteria(options?: DesignCriteriaOptions): DesignCriteriaConfig;
export { loadDesignCriteria as resolveCriteria };
export declare function checkDesignMarkdown(markdown: string, config: CheckConfig, options?: { file?: string; failOnGap?: boolean }): CheckResult;
export declare function renderCriteriaMarkdown(criteria: readonly BuiltinCriterion[]): string;
export declare function renderScaffold(config: CheckConfig, markdown?: string): string;
export declare function runDesignCriteriaCli(args: string[]): DesignCriteriaCliResult;
`,
  );
  const runnerPool = await readFile("src/runner-pool/types.ts", "utf8");
  await writeFile(
    "dist/runner-pool/index.d.ts",
    runnerPool +
      `
export interface MeasureRunnerPoolOptions {
  selfRepo: string;
  token?: string;
  apiBaseUrl?: string;
  allowUnauthenticated?: boolean;
  excludeJobId?: number;
  excludeJobName?: string;
  excludeRunId?: number;
  excludeSelfSlot?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export interface RunnerPoolCliResult {
  data: unknown;
  human: string | null;
  error: (Error & { readonly code: string; readonly nextAction: string }) | null;
  warnings: { code: string; message: string }[];
  silent: boolean;
  stderr: readonly string[];
  exitCode: 0 | 1 | 2 | undefined;
  rawHumanError: boolean;
}

export declare function parseRunnerPoolConfig(input: unknown): RunnerPoolConfig;
export declare function loadRunnerPoolConfig(path?: string): RunnerPoolConfig;
export declare function measureRunnerPool(input: RunnerPoolConfig, options: MeasureRunnerPoolOptions): Promise<PoolSnapshot>;
export declare function decidePoolBudget(config: RunnerPoolConfig, snapshot: PoolSnapshot, req: PoolBudgetRequest): PoolBudgetDecision;
export declare function runRunnerPoolCli(args: string[]): Promise<RunnerPoolCliResult>;
`,
  );
  await mkdir(".pack/templates", { recursive: true });
  await writeFile(
    ".pack/package.json",
    JSON.stringify(stripPackageManifest(manifest), null, 2) + "\n",
  );
  await cp("dist", ".pack/dist", { recursive: true });
  await cp("skills", ".pack/skills", { recursive: true });
  await cp("../../templates/workflows/ci-recovery.yml", ".pack/templates/ci-recovery.yml");
  await cp("../../templates/workflows/design-criteria.yml", ".pack/templates/design-criteria.yml");
  await cp("../../LICENSE", ".pack/LICENSE");
  await cp("README.md", ".pack/README.md");
}
