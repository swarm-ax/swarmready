import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { shellQuote } from "../shared/output.ts";
import {
  adminAdmissionKey,
  pathAdmissionKey,
  type createLinuxAdmissionProvider,
  type LinuxAdmissionLockProvider,
} from "./admission.ts";
import {
  builtInRecoveryCommand,
  commitTerminalRecord,
  defaultJournalDir,
  readDispatchRecord,
  withExcludedDirs,
} from "./journal.ts";
import { removeMissingAdmin } from "./missing-admin-remove.ts";
import type { MissingAdminInput } from "./missing-admin-verify.ts";
import { readSetupOwnerReceipt, verifyTargetPinMatches } from "./owner-receipt.ts";
import { hasUserinfo } from "./remote-url.ts";
import {
  removeCandidate,
  type RemoveCandidateOptions,
  type RemoveCandidateResult,
} from "./remove.ts";
import { sanitizeDiagnostic } from "./setup-config.ts";

export function recoveryHint(
  repoCommon: string,
  canonicalTarget: string,
  journalRoot: string | undefined,
): string | undefined {
  try {
    const result = readSetupOwnerReceipt({
      repoCommon,
      canonicalTarget,
      ...(journalRoot === undefined ? {} : { journalRoot }),
    });
    if (result.status !== "ok") return;
    const st = lstatSync(canonicalTarget, { bigint: true });
    if (
      !st.isDirectory() ||
      !verifyTargetPinMatches(
        { dev: String(st.dev), ino: String(st.ino), birthtimeNs: String(st.birthtimeNs) },
        result.receipt.targetPin,
      )
    )
      return;
    const hint =
      "swarmready worktree recover --config FILE --target " +
      shellQuote(canonicalTarget) +
      " --ownership CONFIG";
    return sanitizeDiagnostic(hint) === hint && !hasUserinfo(hint) ? hint : undefined;
  } catch {
    return;
  }
}

function exclusiveProvider(
  provider: LinuxAdmissionLockProvider,
): provider is ReturnType<typeof createLinuxAdmissionProvider> {
  return "verifyHeldExclusive" in provider && typeof provider.verifyHeldExclusive === "function";
}

type Options = RemoveCandidateOptions &
  Pick<MissingAdminInput, "sealed" | "candidate" | "userConfigPath" | "verifyBudgetMs">;

type Result =
  | RemoveCandidateResult
  | { ok: true; next: string }
  | {
      ok: false;
      reason: "recovery-required" | "remove-failed";
      detail: string;
      next: string;
      mutated: boolean;
      batchHalted: boolean;
    };

export async function removeSealedCandidate(options: Options): Promise<Result> {
  const { admission, hold, common, sealed } = options;
  const { canonicalAdmin: admin, canonicalTarget: target } = sealed.payload;
  let missing: boolean | undefined;
  try {
    lstatSync(admin);
    missing = false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") missing = true;
  }
  if (missing === false) return removeCandidate(options);
  const configured = options.recoveryCommand;
  const next = sanitizeDiagnostic(
    builtInRecoveryCommand({
      branch: "missingAdmin",
      journalExists: false,
      journalPath: "",
      repoPath: options.repo,
      targetPath: target,
      ...(configured !== undefined && sanitizeDiagnostic(configured) === configured
        ? { configuredH: configured }
        : {}),
    }),
  );
  let mutated = false;
  const keep = (reason: "recovery-required" | "remove-failed" = "recovery-required") => ({
    ok: false as const,
    reason,
    next,
    mutated,
    batchHalted: true,
    detail: "Inspect the checkout and unresolved removal record before repair.",
  });
  try {
    const journal = options.journalDir ?? defaultJournalDir();
    const keys = [pathAdmissionKey(common, target), adminAdmissionKey(common, admin)];
    if (
      process.platform === "darwin" ||
      missing !== true ||
      journal === undefined ||
      !exclusiveProvider(admission) ||
      !(await admission.verifyHeldExclusive(hold, keys))
    )
      return keep();
    const dispatch = readDispatchRecord(sealed.dispatchPath);
    if (dispatch.status !== "ok" || !isDeepStrictEqual(dispatch.record, sealed.dispatchRecord))
      return keep();
    // The remover verifies the sealed digest, attempt, live hold ID and registration
    // twice, keeping the verified directory descriptor open through deletion.
    const result = await removeMissingAdmin({ ...options, repairCommand: next });
    mutated = result.ok || result.reason === "remove-failed";
    if (!result.ok) return { ...keep(result.reason), next: result.next };
    if (!(await admission.verifyHeldExclusive(hold, keys))) return keep();
    const completed = commitTerminalRecord(
      journal,
      sealed.dispatchRecord,
      "completed",
      "Verified scoped removal after Git admin loss.",
      {
        resolvedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
        dirCheck: withExcludedDirs(options.journalDirCheck, [target, admin]),
      },
    );
    if (!completed.ok) return keep();
    return { ok: true as const, next: options.listCommand ?? "swarmready help worktree" };
  } catch {
    return keep();
  } finally {
    await admission.release(hold);
  }
}
